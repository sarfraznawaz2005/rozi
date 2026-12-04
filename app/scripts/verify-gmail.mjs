// TASK-038, TASK-153, TASK-154, TASK-156: the Gmail link, the reader, the Support agent and Approve and send in the real app, against a fake Google on 127.0.0.1 (no real Google is reached).
// Run: npx electron-vite build && node scripts/verify-gmail.mjs
// Fresh temp data folder (ROZI_USER_DATA), kept for the 3 starts of one run, then removed; port 9410.
// Start 1: the owner types the Desktop client, clicks Link Gmail; the fake "browser" opens the fake Google page, which
// sends it back to Rozi's 127.0.0.1 address with a code. The fake Google checks PKCE (S256), the redirect and the client.
// No client secret, refresh token or access token is in any file in the data folder in plain text (database, logs).
// Start 2: Rozi is linked from the saved, sealed token alone, and "Check the link" gets a new access token with it.
// Start 3: Google ends the access (the fake revokes the token): Check says so and Rozi is not linked. Then a new
// sign-in and Unlink: Rozi asks Google to revoke the token and forgets it.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { listenSafe } from './lib/listen.mjs';
const electron = createRequire(import.meta.url)('electron');
const PORT = 9410;
const CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com';
const SECRET = 'GOCSPX-verify-secret-ZZQ';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];
const userData = mkdtempSync(join(tmpdir(), 'rozi-gmail-'));

// ---------- the fake Google ----------
const g = { challenge: '', redirect: '', refresh: null, n: 0, revoked: [], grants: { code: 0, refresh: 0 }, accessIssued: [] };
const fake = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const u = new URL(req.url, 'http://x');
    const form = new URLSearchParams(body);
    const json = (code, o) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(o));
    if (u.pathname === '/auth') {
      g.challenge = u.searchParams.get('code_challenge');
      g.redirect = u.searchParams.get('redirect_uri');
      g.authQuery = Object.fromEntries(u.searchParams);
      res.writeHead(302, { location: `${g.redirect}/?code=good-code&state=${encodeURIComponent(u.searchParams.get('state'))}` }).end();
      return;
    }
    if (u.pathname === '/token') {
      if (form.get('client_id') !== CLIENT_ID || form.get('client_secret') !== SECRET) return json(401, { error: 'invalid_client' });
      const scope = 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send';
      if (form.get('grant_type') === 'authorization_code') {
        const pkce = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') === g.challenge;
        if (form.get('code') !== 'good-code' || !pkce || form.get('redirect_uri') !== g.redirect) return json(400, { error: 'invalid_grant' });
        g.grants.code++;
        g.refresh = `1//refresh-ZZQ-${++g.n}`;
        const access = `ya29.access-ZZQ-${g.n}`;
        g.accessIssued.push(access);
        return json(200, { access_token: access, refresh_token: g.refresh, scope, expires_in: 3599, token_type: 'Bearer' });
      }
      if (form.get('grant_type') === 'refresh_token') {
        if (form.get('refresh_token') !== g.refresh || g.revoked.includes(g.refresh)) return json(400, { error: 'invalid_grant' });
        g.grants.refresh++;
        const access = `ya29.access-ZZQ-r${g.grants.refresh}`;
        g.accessIssued.push(access);
        return json(200, { access_token: access, scope, expires_in: 3599, token_type: 'Bearer' });
      }
    }
    if (u.pathname === '/revoke') {
      g.revoked.push(form.get('token') ?? u.searchParams.get('token'));
      return json(200, {});
    }
    // TASK-156: the one send route. Every POST is counted and kept; nothing leaves this PC.
    if (u.pathname === '/gmail/v1/users/me/messages/send') {
      const tok = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      if (!g.accessIssued.includes(tok)) return json(401, { error: { code: 401 } });
      g.sends = g.sends ?? [];
      g.sends.push({ method: req.method, body: JSON.parse(body || '{}') });
      if (g.failNextSend) {
        g.failNextSend = false;
        return json(500, { error: { code: 500, message: 'Backend Error' } });
      }
      return json(200, { id: `sent-${g.sends.length}`, threadId: JSON.parse(body || '{}').threadId });
    }
    if (u.pathname === '/gmail/v1/users/me/messages' || u.pathname.startsWith('/gmail/v1/users/me/messages/')) {
      const tok = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      if (!g.accessIssued.includes(tok)) return json(401, { error: { code: 401 } });
      if (u.pathname === '/gmail/v1/users/me/messages') {
        g.listQuery = `${u.searchParams.getAll('labelIds').join(',')} ${u.searchParams.get('q')}`;
        return json(200, { messages: MAILS.map((m) => ({ id: m.id, threadId: m.threadId })) });
      }
      const id = u.pathname.split('/').pop();
      if (id === 'attachments' || u.pathname.includes('/attachments/')) g.attachmentReads = (g.attachmentReads ?? 0) + 1;
      g.gets = (g.gets ?? 0) + 1;
      return json(200, MAILS.find((m) => m.id === id) ?? {});
    }
    if (u.pathname === '/gmail/v1/users/me/profile') {
      const tok = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      if (!g.accessIssued.includes(tok)) return json(401, { error: { code: 401 } });
      return json(200, { emailAddress: 'owner.business@example.com' });
    }
    json(404, {});
  });
});
const base = `http://127.0.0.1:${await listenSafe(fake)}`;

// Made-up sample mail (TASK-153): one good, one fake bank mail that fails Google's checks, one auto-reply.
const enc = (t) => Buffer.from(t).toString('base64url');
const GOOD_AR = 'mx.google.com; dkim=pass header.i=@shop.example; spf=pass smtp.mailfrom=buyer@shop.example; dmarc=pass header.from=shop.example';
const mail = (id, headers, text) => ({ id, threadId: `t-${id}`, internalDate: String(Date.now() - 60_000), payload: { mimeType: 'multipart/alternative', headers: headers.map(([name, value]) => ({ name, value })), parts: [{ mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset=UTF-8' }], body: { data: enc(text) } }, { mimeType: 'application/pdf', filename: 'x.pdf', body: { attachmentId: 'a1', size: 10 } }] } });
const MAILS = [
  mail('good1', [['Authentication-Results', GOOD_AR], ['From', 'Ayesha <buyer@shop.example>'], ['Subject', 'CV service question'], ['Message-ID', '<g1@shop.example>']], 'Hello, is the CV service open this week? ZZQGOODBODY'),
  mail('bad1', [['Authentication-Results', 'mx.google.com; dkim=fail; spf=fail smtp.mailfrom=bank.example; dmarc=fail header.from=bank.example'], ['From', 'Bank <alerts@bank.example>'], ['Subject', 'Verify your account'], ['Message-ID', '<b1@bank.example>']], 'Send your PIN now ZZQBADBODY'),
  mail('auto1', [['Authentication-Results', GOOD_AR], ['From', 'buyer@shop.example'], ['Subject', 'Out of office'], ['Auto-Submitted', 'auto-replied']], 'I am away ZZQAUTOBODY'),
];

async function launch() {
  const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake', ROZI_TEST_NO_MAIL_TIMER: '1' }, stdio: 'ignore' });
  let browser;
  let win;
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
  }
  for (let i = 0; i < 30 && !win; i++) (win = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  win.on('pageerror', (e) => errors.push(String(e)));
  win.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  await win.locator('h1').first().waitFor();
  await win.evaluate((b) => window.rozi.invoke('test:gmail:fake', { base: b }), base);
  const close = async () => {
    await browser?.close().catch(() => {});
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {}
    await sleep(1500);
  };
  return { win, close };
}
const toInbox = async (win) => {
  await win.evaluate(() => (location.hash = '#/inbox'));
  await win.getByTestId('gmail-link').waitFor();
};
/** Every file in the data folder (database, WAL, logs): none may hold a secret or token in plain text. */
function plainSecretsIn(dir) {
  const hits = [];
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.size < 200 * 1024 * 1024) {
        const buf = readFileSync(p);
        for (const t of [SECRET, 'refresh-ZZQ', 'access-ZZQ', 'good-code', 'ZZQBADBODY', 'ZZQAUTOBODY']) if (buf.includes(Buffer.from(t)) || buf.includes(Buffer.from(t, 'utf16le'))) hits.push(`${p.slice(userData.length)}: ${t}`);
      }
    }
  };
  walk(dir);
  return hits;
}

let app;
try {
  // ---------- Start 1: add the client, link Gmail ----------
  app = await launch();
  let w = app.win;
  await sleep(12000); // the same for the key made at start
  await w.evaluate(() => window.rozi.invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false }));
  await w.reload();
  await w.locator('main h1').first().waitFor();
  await w.evaluate((b) => window.rozi.invoke('test:gmail:fake', { base: b }), base);
  await toInbox(w);
  await w.getByTestId('gmail-step-client').waitFor();
  await w.getByTestId('gmail-type').click();
  await w.getByTestId('gmail-client-id').fill('not-a-client-id');
  await w.getByTestId('gmail-client-secret').fill(SECRET);
  await w.getByTestId('gmail-save-client').click();
  const badIdMsg = await w.getByTestId('gmail-msg').innerText();
  await w.getByTestId('gmail-client-id').fill(CLIENT_ID);
  await w.getByTestId('gmail-save-client').click();
  await w.getByTestId('gmail-step-link').waitFor();
  checks.clientSavedTypedAndBadIdRefused = /apps\.googleusercontent\.com/.test(badIdMsg) && (await w.getByTestId('gmail-step-link').innerText()).includes('1234…apps.googleusercontent.com');
  await w.getByTestId('gmail-sign-in').click();
  await w.getByTestId('gmail-step-linked').waitFor({ timeout: 20_000 });
  const account = await w.getByTestId('gmail-account').innerText();
  const q = g.authQuery ?? {};
  checks.signInLoopbackPkce =
    account === 'owner.business@example.com' &&
    q.code_challenge_method === 'S256' &&
    q.access_type === 'offline' &&
    q.prompt === 'consent' &&
    /^http:\/\/127\.0\.0\.1:\d+$/.test(q.redirect_uri) &&
    q.scope.split(' ').sort().join(' ') === 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send' &&
    g.grants.code === 1 &&
    (await w.getByTestId('inbox-linked').count()) === 1;
  notes.push(`linked ${account}; loopback ${q.redirect_uri}; scope "${q.scope}"`);
  const listenerClosed = await fetch(q.redirect_uri).then(
    () => false,
    () => true,
  );
  checks.listenerClosedAfterAnswer = listenerClosed;
  await sleep(12000); // let Windows keep the key that unlocks sealed values before the hard stop (TASK-188)
  await app.close();
  app = null;
  const hits1 = plainSecretsIn(userData);
  checks.noPlainSecretOrTokenOnDisk = hits1.length === 0;
  if (hits1.length) notes.push(`plain secrets found: ${hits1.join('; ')}`);

  // ---------- Start 2: restart; linked from the sealed token alone ----------
  app = await launch();
  w = app.win;
  await toInbox(w);
  const linkedAtStart = (await w.getByTestId('gmail-link').getAttribute('data-linked')) === '1';
  const before = g.grants.refresh;
  await w.getByTestId('gmail-check').click();
  await w.getByTestId('gmail-msg').waitFor();
  const msg2 = await w.getByTestId('gmail-msg').innerText();
  checks.survivesRestart = linkedAtStart && msg2 === 'The link works.' && g.grants.refresh === before + 1 && g.grants.code === 1;
  // The reader: Check now reads the 3 sample mails; 1 is shown, 2 are filtered with the reason; a second check adds nothing.
  await w.getByTestId('inbox-check-now').click();
  await w.getByTestId('inbox-item').first().waitFor({ timeout: 20_000 });
  const items = await w.getByTestId('inbox-item').count();
  await w.getByTestId('inbox-item').first().click();
  const body = await w.getByTestId('inbox-text').innerText();
  const lastRun = await w.getByTestId('inbox-last-run').innerText();
  await w.getByTestId('inbox-filtered-toggle').click();
  const filteredText = await w.getByTestId('inbox-filtered').allInnerTexts();
  const gets1 = g.gets;
  await w.getByTestId('inbox-check-now').click();
  await w.getByText(/0 new, 0 filtered/).waitFor({ timeout: 20_000 });
  checks.readerShowsGoodFiltersBad =
    items === 1 &&
    body.includes('ZZQGOODBODY') &&
    /1 new, 2 filtered/.test(lastRun) &&
    filteredText.length === 2 &&
    filteredText.some((t) => /DMARC failed/.test(t) && /alerts@bank\.example/.test(t) && !t.includes('ZZQBADBODY')) &&
    filteredText.some((t) => /automatic or list mail/.test(t) && !t.includes('ZZQAUTOBODY')) &&
    g.listQuery === 'INBOX newer_than:14d' &&
    !g.attachmentReads &&
    g.gets === gets1 &&
    gets1 === 3;
  // TASK-154, the automatic path with no AI provider: after a read, new ok mail goes to the Support agent. The refund
  // mail is sent to the owner by Rozi's rules (no AI); the plain question stops the batch with a clear line, because
  // no AI provider is set. Needs You lists the refund mail; "Done" there marks it handled on the Inbox page.
  MAILS.push(
    mail('refund2', [['Authentication-Results', GOOD_AR], ['From', 'Ayesha <buyer@shop.example>'], ['Subject', 'Planner'], ['Message-ID', '<r2@shop.example>']], 'The file does not open. I want a refund please.'),
    mail('plain2', [['Authentication-Results', GOOD_AR], ['From', 'Bilal <bilal@shop.example>'], ['Subject', 'Sizes'], ['Message-ID', '<p2@shop.example>']], 'Hi, does the planner come in A5 size?'),
  );
  MAILS[MAILS.length - 2].internalDate = String(Date.now() - 30_000);
  MAILS[MAILS.length - 1].internalDate = String(Date.now() - 20_000);
  await w.getByTestId('inbox-check-now').click();
  await w.getByTestId('inbox-support-problem').waitFor({ timeout: 30_000 });
  const problem = await w.getByTestId('inbox-support-problem').innerText();
  await w.locator('[data-testid="inbox-item"]', { hasText: 'Planner' }).click();
  await w.getByTestId('inbox-elevated').waitFor({ timeout: 10_000 });
  const elevatedText = await w.getByTestId('inbox-elevated').innerText();
  const st = await w.evaluate(() => window.rozi.invoke('approvals:state', undefined));
  const mailItems = st.waiting.filter((i) => i.source === 'mail');
  await w.evaluate((id) => window.rozi.invoke('approvals:decide', { id, action: 'done' }), mailItems[0]?.id ?? 'none');
  await w.getByTestId('inbox-check-now').click();
  await w.locator('[data-testid="inbox-item"]', { hasText: 'Planner' }).click();
  await w.locator('[data-testid="inbox-support"][data-state="handled"]').waitFor({ timeout: 10_000 });
  const plainBox = await (async () => {
    await w.locator('[data-testid="inbox-item"]', { hasText: 'Sizes' }).click();
    return w.getByTestId('inbox-support').getAttribute('data-outcome');
  })();
  checks.autoSupportAfterRead =
    /refund/i.test(elevatedText) &&
    /The Support agent stopped/.test(problem) &&
    mailItems.length === 1 &&
    mailItems[0].title === 'An email needs your answer' &&
    !mailItems[0].summary.includes('refund please') &&
    plainBox === 'none';
  // TASK-156, Approve and send. A draft for the good mail (a test hook; no AI). Changed text fails, reuse of an
  // approval fails, and only the exact approved draft reaches the fake Google, once.
  const NL = String.fromCharCode(10);
  const CRLF = String.fromCharCode(13, 10);
  const { replyId: r1 } = await w.evaluate((b) => window.rozi.invoke('test:mail:draft', { mailId: 'good1', subject: 'Re: CV service question', body: b }), ['Hello Ayesha,', 'Yes, the CV service is open this week.', 'Best regards'].join(NL));
  await w.locator('[data-testid="inbox-item"]', { hasText: 'CV service' }).click();
  await w.getByTestId('inbox-draft-box').waitFor({ timeout: 10_000 });
  const listA = await w.evaluate(() => window.rozi.invoke('mail:list', undefined));
  const shownA = listA.messages.find((m) => m.id === 'good1').reply;
  const toShown = await w.getByTestId('inbox-draft-to').innerText();
  // The owner edits the draft: a new draft replaces it.
  await w.getByTestId('inbox-edit').click();
  await w.getByTestId('inbox-edit-body').fill(['Hello Ayesha,', 'Yes, the CV service is open this week. Send your old CV when you are ready.', 'Best regards'].join(NL));
  await w.getByTestId('inbox-edit-save').click();
  await w.getByText('Made by The owner (edited).').waitFor({ timeout: 10_000 });
  const listB = await w.evaluate(() => window.rozi.invoke('mail:list', undefined));
  const shownB = listB.messages.find((m) => m.id === 'good1').reply;
  const tryOld = await w.evaluate(([id, hash]) => window.rozi.invoke('mail:send', { replyId: id, hash }).then(() => 'sent', (e) => String(e?.message ?? e)), [r1, shownA.send.hash]);
  const tryStale = await w.evaluate(([id, hash]) => window.rozi.invoke('mail:send', { replyId: id, hash }).then(() => 'sent', (e) => String(e?.message ?? e)), [shownB.id, shownA.send.hash]);
  const sendsBefore = (g.sends ?? []).length;
  await w.getByTestId('inbox-send').click();
  await w.getByTestId('inbox-send-confirm').click();
  await w.getByText(/^Reply sent on /).waitFor({ timeout: 20_000 });
  const reuse = await w.evaluate(([id, hash]) => window.rozi.invoke('mail:send', { replyId: id, hash }).then(() => 'sent', (e) => String(e?.message ?? e)), [shownB.id, shownB.send.hash]);
  const sent = g.sends ?? [];
  const raw = sent[0] ? Buffer.from(sent[0].body.raw, 'base64url').toString('utf8') : '';
  const [head = '', b64 = ''] = raw.split(CRLF + CRLF);
  const sentBody = Buffer.from(b64.split(CRLF).join(''), 'base64').toString('utf8');
  checks.approveSendsExactDraftOnce =
    toShown === 'To: buyer@shop.example' &&
    shownB.id !== r1 &&
    /no longer open/.test(tryOld) &&
    /changed after you read it/.test(tryStale) &&
    sendsBefore === 0 &&
    sent.length === 1 &&
    sent[0].method === 'POST' &&
    sent[0].body.threadId === 't-good1' &&
    head.includes('To: buyer@shop.example' + CRLF) &&
    head.includes('Subject: Re: CV service question' + CRLF) &&
    head.includes('In-Reply-To: <g1@shop.example>') &&
    sentBody === shownB.body.split(NL).join(CRLF) &&
    /already sent once|no longer open/.test(reuse);
  notes.push(`send: old "${tryOld}"; stale "${tryStale}"; reuse "${reuse}"; posts ${sent.length}; head ${JSON.stringify(head)}`);
  // The draft filter blocks a draft with a phone number and an unknown link: no send button works.
  await w.evaluate(() => window.rozi.invoke('test:mail:draft', { mailId: 'plain2', subject: 'Re: Sizes', body: 'Call me on 0300 1234567 or see https://evil.example/x' }));
  await w.getByTestId('inbox-check-now').click();
  await w.locator('[data-testid="inbox-item"]', { hasText: 'Sizes' }).click();
  await w.getByTestId('inbox-send-blocked').waitFor({ timeout: 10_000 });
  const blockedText = await w.getByTestId('inbox-send-blocked').innerText();
  checks.filterBlocksSend = /a phone number/.test(blockedText) && /a link that is not on the allowed list/.test(blockedText) && (await w.getByTestId('inbox-send').isDisabled()) && (g.sends ?? []).length === 1;
  notes.push(`blocked: "${blockedText}"`);
  // Gmail answers a send with an error (500): exactly one POST, no retry, the page says Rozi does not know if it left,
  // and the draft cannot be sent again.
  const { replyId: r2 } = await w.evaluate(() => window.rozi.invoke('test:mail:draft', { mailId: 'plain2', subject: 'Re: Sizes', body: 'Hello Bilal, thank you for asking. I will check and write again soon.' }));
  await w.getByTestId('inbox-check-now').click();
  await w.locator('[data-testid="inbox-item"]', { hasText: 'Sizes' }).click();
  await w.locator(`[data-testid="inbox-draft-box"][data-reply="${r2}"]`).waitFor({ timeout: 10_000 });
  g.failNextSend = true;
  const posts0 = (g.sends ?? []).length;
  await w.getByTestId('inbox-send').click();
  await w.getByTestId('inbox-send-confirm').click();
  await w.getByTestId('inbox-last-send').waitFor({ timeout: 20_000 });
  const failText = await w.getByTestId('inbox-last-send').innerText();
  const listC = await w.evaluate(() => window.rozi.invoke('mail:list', undefined));
  const shownC = listC.messages.find((m) => m.id === 'plain2').reply;
  const again = await w.evaluate(([id, hash]) => window.rozi.invoke('mail:send', { replyId: id, hash }).then(() => 'sent', (e) => String(e?.message ?? e)), [r2, shownC.send.hash]);
  checks.failedSendIsFinal = (g.sends ?? []).length === posts0 + 1 && /does not know if this email left/.test(failText) && (await w.getByTestId('inbox-send').isDisabled()) && /already sent once/.test(again) && (g.sends ?? []).length === posts0 + 1;
  notes.push(`failed send: "${failText}"; again "${again}"; posts ${(g.sends ?? []).length}`);
  notes.push(`support: problem "${problem}"; elevated "${elevatedText.replace(/\s+/g, ' ')}"; needs-you ${JSON.stringify(mailItems.map((i) => ({ title: i.title, summary: i.summary })))}; plain mail box ${plainBox}`);
  notes.push(`reader: ${items} shown, last run "${lastRun}", filtered ${JSON.stringify(filteredText)}, list "${g.listQuery}", gets ${g.gets}`);
  notes.push(`after restart: linked=${linkedAtStart}, check "${msg2}", refresh grants ${g.grants.refresh}, code grants ${g.grants.code}`);
  await app.close();
  app = null;

  const hits2 = plainSecretsIn(userData);
  checks.noFilteredBodyOrTokenOnDiskAfterReading = hits2.length === 0;
  if (hits2.length) notes.push(`after reading: ${hits2.join('; ')}`);

  // ---------- Start 3: Google ends the access; then link again and unlink ----------
  g.revoked.push(g.refresh);
  app = await launch();
  w = app.win;
  await toInbox(w);
  await w.getByTestId('gmail-check').click();
  await w.getByTestId('gmail-step-link').waitFor();
  const msg3 = await w.getByTestId('gmail-msg').innerText();
  checks.endedAccessIsShown = /Google ended Rozi's access/.test(msg3) && (await w.getByTestId('gmail-link').getAttribute('data-linked')) === '0';
  await w.getByTestId('gmail-sign-in').click();
  await w.getByTestId('gmail-step-linked').waitFor({ timeout: 20_000 });
  const token = g.refresh;
  await w.getByTestId('gmail-unlink').click();
  await w.getByRole('button', { name: 'Unlink', exact: true }).last().click();
  await w.getByTestId('gmail-step-link').waitFor();
  const status = await w.evaluate(() => window.rozi.invoke('mail:gmail:status', undefined));
  checks.unlinkRevokesAndForgets = g.revoked.includes(token) && !status.linked && status.account === null && status.clientSet && !JSON.stringify(status).includes(SECRET);
  notes.push(`end: "${msg3}"; revoked ${g.revoked.length}; status ${JSON.stringify(status)}`);
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`errors: ${errors.slice(0, 5).join(' | ')}`);
} catch (e) {
  notes.push(`FAILED: ${e?.stack ?? e}`);
} finally {
  await app?.close();
  fake.closeAllConnections();
  fake.close();
  rmSync(userData, { recursive: true, force: true });
}

const total = Object.keys(checks).length;
const passed = Object.values(checks).filter(Boolean).length;
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'PASS' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`note: ${n}`);
console.log(`${passed}/${total} checks passed`);
process.exit(passed === total && total === 14 ? 0 : 1);

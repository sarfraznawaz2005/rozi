import { Monitor, Moon, Sun } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Combobox } from '@renderer/components/ui/combobox';
import { confirm } from '@renderer/components/ui/confirm';
import { Segmented } from '@renderer/components/ui/misc';
import { Card, CardContent, CardDescription, CardHeader, CardTitle, Input, PageHeader } from '@renderer/components/ui/primitives';
import { Select } from '@renderer/components/ui/select';
import { Switch } from '@renderer/components/ui/switch';
import { codeOf, COUNTRY_NAMES, nameOf, PAYONEER_CONFIRM } from '@renderer/lib/countries';
import { call, errorText } from '@renderer/lib/ipc';
import { Button } from '@renderer/components/ui/button';
import { PcChecks } from '@renderer/components/pc-checks';
import { aiChannels } from '@shared/ipc/ai';
import { webChannels, type SearchView } from '@shared/ipc/web';
import { listingsChannels, type GumroadView } from '@shared/ipc/listings';
import { useSettings } from '@renderer/stores/settings';
import { useTheme } from '@renderer/stores/theme';
import type { ThemePref } from '@shared/ipc/app';
import { BudgetPrefs, type NotificationPrefs, type SettingsPatch, type ShellMode } from '@shared/ipc/settings';

const TIME_ZONES = Intl.supportedValuesOf('timeZone');
const ASK_MINUTES = ['5', '15', '30', '60', '120', '240'] as const;
const fmt = new Intl.NumberFormat('en');

function Section({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-1">{children}</CardContent>
    </Card>
  );
}

function Row({ title, text, children }: { title: string; text?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-6 py-2">
      <div className="min-w-0">
        <div className="text-sm font-medium">{title}</div>
        {text ? <div className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">{text}</div> : null}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

/** Number box that saves when the owner leaves it or presses Enter. */
function TokenInput({ label, value, onCommit }: { label: string; value: number; onCommit: (n: number) => boolean }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Number(text.replaceAll(',', '').trim());
    // A refused number is replaced by the saved value, so the box never shows a value that is not saved.
    if (n !== value && !onCommit(n)) setText(String(value));
  };
  return (
    <Input
      aria-label={label}
      inputMode="numeric"
      className="w-36 text-right tabular-nums"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && (e.currentTarget as HTMLInputElement).blur()}
    />
  );
}

const NOTIFY: { key: keyof NotificationPrefs; title: string; text: string }[] = [
  { key: 'permission', title: 'Permission needed', text: 'An agent asks before it does something, for example a scheduled run.' },
  { key: 'humanAction', title: 'Human action needed', text: 'An agent is stopped and needs you, for example to sign in.' },
  { key: 'workDone', title: 'Work done', text: 'An agent finished a task.' },
  { key: 'workFailed', title: 'Work failed', text: 'An agent could not finish a task.' },
];

/** Settings (PLAN section 9). Each change saves at once to the database. */
export function SettingsPage() {
  const { pref, setPref } = useTheme();
  const { settings: s, error, load, save } = useSettings();
  const [budgetError, setBudgetError] = useState<string | null>(null);

  useEffect(() => {
    void load();
  }, [load]);

  const update = async (patch: SettingsPatch) => {
    try {
      await save(patch);
      toast.success('Saved');
      return true;
    } catch (err) {
      toast.error(errorText(err));
      return false;
    }
  };

  if (!s) {
    return (
      <div className="mx-auto max-w-3xl space-y-6">
        <PageHeader title="Settings" />
        <p className="text-sm text-muted-foreground">{error ?? 'Loading…'}</p>
      </div>
    );
  }

  const togglePayoneer = async (on: boolean) => {
    if (on && !(await confirm(PAYONEER_CONFIRM))) return;
    void update({ payout: { ...s.payout, payoneer: on } });
  };

  const saveBudget = (b: Partial<typeof s.budget>): boolean => {
    const next = { ...s.budget, ...b };
    const p = BudgetPrefs.safeParse(next);
    if (!p.success) {
      setBudgetError(
        p.error.issues[0]?.code === 'custom' ? p.error.issues[0].message : 'Use a whole number from 1,000 to 10,000,000.',
      );
      return false;
    }
    setBudgetError(null);
    void update({ budget: p.data });
    return true;
  };

  const setShell = async (mode: ShellMode) => {
    if (mode === 'always') {
      const ok = await confirm({
        title: 'Always allow shell commands?',
        description:
          'Agents can then run commands on this PC without asking you. A command can delete or change files, and can use your logins on this PC. Rozi still asks after an agent reads a web page or email, and for risky commands, but these checks can miss things. Turn this on only if you accept the risk.',
        confirmLabel: 'Always allow',
        tone: 'danger',
      });
      if (!ok) return;
    }
    void update({ shellMode: mode });
  };

  const noPayout = !s.payout.localBank && !s.payout.mobileWallet && !s.payout.payoneer;

  return (
    <div className="mx-auto max-w-3xl space-y-6 pb-10">
      <PageHeader title="Settings" description="Each change saves at once." />

      <Section title="Appearance" description="Light, dark, or follow Windows.">
        <Segmented<ThemePref>
          ariaLabel="Theme"
          value={pref}
          onChange={(v) => void setPref(v)}
          options={[
            { value: 'light', label: 'Light', icon: Sun },
            { value: 'dark', label: 'Dark', icon: Moon },
            { value: 'system', label: 'System', icon: Monitor },
          ]}
        />
      </Section>

      <Section title="Country" description="Rozi shows only the earning ways that can pay you in this country.">
        <Combobox
          ariaLabel="Country"
          value={nameOf(s.country)}
          onChange={(n) => {
            const code = codeOf(n);
            if (code && code !== s.country) void update({ country: code });
          }}
          options={COUNTRY_NAMES}
          placeholder="Choose your country"
          searchPlaceholder="Type a country name"
          emptyText="No country with that name."
          allowCustom={false}
          mono={false}
          className="max-w-sm"
        />
      </Section>

      <Section title="Payout methods" description="An earning way shows only if one of these methods can receive its payouts.">
        <Row title="Local bank account" text="Bank transfers, and Raast where your bank supports it.">
          <Switch ariaLabel="Local bank account" checked={s.payout.localBank} onChange={(v) => void update({ payout: { ...s.payout, localBank: v } })} />
        </Row>
        <Row title="Mobile wallet" text="For example JazzCash or Easypaisa.">
          <Switch ariaLabel="Mobile wallet" checked={s.payout.mobileWallet} onChange={(v) => void update({ payout: { ...s.payout, mobileWallet: v } })} />
        </Row>
        <Row title="Payoneer" text="Adds ways such as Fiverr and Etsy. It can charge a yearly low-activity fee.">
          <Switch ariaLabel="Payoneer" checked={s.payout.payoneer} onChange={(v) => void togglePayoneer(v)} />
        </Row>
        {noPayout ? <p className="text-[13px] text-warning">With no payout method on, Rozi cannot show any earning way.</p> : null}
      </Section>

      <Section title="AI images" description="Images from a cloud AI cost money. When this is off, posts and flyers use templates, text, and icons.">
        <Row title="Make images with AI" text="Turn this on only if your AI provider can make images. Image use counts against the daily limit.">
          <Switch ariaLabel="Make images with AI" checked={s.aiImages} onChange={(v) => void update({ aiImages: v })} />
        </Row>
        {s.aiImages ? <ImageProviderRow /> : null}
      </Section>

      <Section title="Desktop notifications" description="Windows can drop notifications. The app lists and the tray always show every item.">
        {NOTIFY.map((n) => (
          <Row key={n.key} title={n.title} text={n.text}>
            <Switch ariaLabel={n.title} checked={s.notifications[n.key]} onChange={(v) => void update({ notifications: { ...s.notifications, [n.key]: v } })} />
          </Row>
        ))}
      </Section>

      <Section title="Token limits" description="AI work stops when a limit is reached. Rozi reserves tokens before each run.">
        <Row title="Daily limit" text={`Tokens for all agents in one day. Now ${fmt.format(s.budget.dailyTokens)}.`}>
          <TokenInput label="Daily token limit" value={s.budget.dailyTokens} onCommit={(n) => saveBudget({ dailyTokens: n })} />
        </Row>
        <Row title="Limit for one run" text={`Tokens for one agent run. Now ${fmt.format(s.budget.runTokens)}.`}>
          <TokenInput label="Token limit for one run" value={s.budget.runTokens} onCommit={(n) => saveBudget({ runTokens: n })} />
        </Row>
        {budgetError ? <p className="text-[13px] text-danger">{budgetError}</p> : null}
      </Section>

      <Section title="Schedule defaults" description="New schedules start with these values. You can change them for each schedule.">
        <Row title="Time zone">
          <Combobox
            ariaLabel="Time zone"
            value={s.schedule.timeZone}
            onChange={(tz) => tz !== s.schedule.timeZone && void update({ schedule: { ...s.schedule, timeZone: tz } })}
            options={TIME_ZONES}
            searchPlaceholder="Type a city, for example Karachi"
            emptyText="No time zone with that name."
            allowCustom={false}
            mono={false}
            className="w-64"
          />
        </Row>
        <Row title="Wait for your answer" text="Each run asks first. No answer in this time means no run.">
          <Select
            ariaLabel="Wait for your answer"
            value={String(s.schedule.askMinutes) as (typeof ASK_MINUTES)[number]}
            onChange={(v) => void update({ schedule: { ...s.schedule, askMinutes: Number(v) } })}
            options={ASK_MINUTES.map((m) => ({ value: m, label: Number(m) < 60 ? `${m} minutes` : `${Number(m) / 60} hour${m === '60' ? '' : 's'}` }))}
            className="w-36"
          />
        </Row>
        <Row title="Missed run" text="A run can be missed while the PC sleeps. Rozi never runs it without asking.">
          <Segmented<'ask' | 'skip'>
            ariaLabel="Missed run"
            value={s.schedule.onMissed}
            onChange={(v) => void update({ schedule: { ...s.schedule, onMissed: v } })}
            options={[
              { value: 'ask', label: 'Ask me' },
              { value: 'skip', label: 'Skip it' },
            ]}
          />
        </Row>
      </Section>

      <Section title="Shell commands" description="Agents can run PowerShell commands on this PC, in their own work folder. The email agent never can.">
        <Row
          title="Shell commands"
          text={
            s.shellMode === 'off'
              ? 'Off. Agents cannot run commands.'
              : s.shellMode === 'ask'
                ? 'Each command waits for your yes. You see the full command first.'
                : 'Commands run without asking. Rozi still asks after an agent reads a web page or email in that run, and for risky commands such as deleting files.'
          }
        >
          <Segmented<ShellMode>
            ariaLabel="Shell commands"
            value={s.shellMode}
            onChange={(v) => void setShell(v)}
            options={[
              { value: 'off', label: 'Off' },
              { value: 'ask', label: 'Ask every time' },
              { value: 'always', label: 'Always allow' },
            ]}
          />
        </Row>
      </Section>

      <WebSearchSection />
      <GumroadSection />

      <Section title="This PC" description="What Rozi needs on this PC: Chrome or Edge, free disk space, and a data folder it can write.">
        <PcChecks />
      </Section>

      <Section title="Startup" description="Rozi works only while the PC is on and Rozi is running.">
        <Row title="Start with Windows" text="Rozi starts hidden in the tray when you sign in to Windows. Installed app only.">
          <Switch ariaLabel="Start with Windows" checked={s.startAtLogin} onChange={(v) => void update({ startAtLogin: v })} />
        </Row>
      </Section>
    </div>
  );
}

/** TASK-109: the provider and model that make AI images. Only OpenAI and custom OpenAI-compatible providers can. */
function ImageProviderRow() {
  const [data, setData] = useState<{ choice: { providerId: string; modelId: string } | null; providers: { id: string; name: string; kind: string }[] } | null>(null);
  const [model, setModel] = useState('');
  const [provider, setProvider] = useState<string | undefined>(undefined);
  useEffect(() => {
    void call(aiChannels.imageGet).then((d) => {
      setData(d);
      setProvider(d.choice?.providerId ?? d.providers[0]?.id);
      setModel(d.choice?.modelId ?? 'gpt-image-1');
    });
  }, []);
  if (!data) return null;
  if (!data.providers.length)
    return <p className="text-[13px] text-warning" data-testid="image-no-provider">No provider can make images. Add an OpenAI or a custom OpenAI-compatible provider on the AI Providers page. Until then, no image is made.</p>;
  const save = async () => {
    try {
      await call(aiChannels.imageSet, provider && model.trim() ? { providerId: provider, modelId: model.trim() } : null);
      toast.success('Image provider saved.');
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  return (
    <div className="flex flex-wrap items-end gap-2 py-2" data-testid="image-provider">
      <div className="w-56">
        <Select value={provider} onChange={setProvider} ariaLabel="Image provider" options={data.providers.map((p) => ({ value: p.id, label: p.name }))} />
      </div>
      <Input value={model} onChange={(e) => setModel(e.target.value)} className="w-48" aria-label="Image model" placeholder="gpt-image-1" />
      <Button size="sm" onClick={() => void save()} data-testid="image-provider-save">
        Save
      </Button>
      <p className="w-full text-xs text-muted-foreground">Each image costs money with a paid key and counts as at least 5,000 tokens in the daily limit. Never Urdu inside an image: Rozi adds Urdu on top as text. Tell customers AI helped.</p>
    </div>
  );
}

/**
 * TASK-121: web search for agents. The owner's own free-tier Tavily key (sealed, never shown again) or the
 * address of a SearXNG the owner runs. Off: agents cannot search.
 */
function WebSearchSection() {
  const [v, setV] = useState<SearchView | null>(null);
  const [provider, setProvider] = useState<'off' | 'tavily' | 'searxng'>('off');
  const [key, setKey] = useState('');
  const [url, setUrl] = useState('');
  const [limit, setLimit] = useState('40');
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const load = (d: SearchView) => {
    setV(d);
    setProvider(d.provider ?? 'off');
    setUrl(d.url ?? '');
    setLimit(String(d.dailyLimit));
  };
  useEffect(() => {
    void call(webChannels.searchGet).then(load);
  }, []);
  if (!v) return null;
  const save = async () => {
    setBusy('save');
    setTest(null);
    try {
      const n = Number(limit);
      const d = await call(webChannels.searchSave, {
        provider: provider === 'off' ? null : provider,
        ...(key.trim() ? { apiKey: key.trim() } : {}),
        url: provider === 'searxng' ? url.trim() || null : null,
        ...(Number.isInteger(n) && n >= 1 && n <= 500 ? { dailyLimit: n } : {}),
      });
      load(d);
      setKey('');
      toast.success('Web search saved');
    } catch (e) {
      toast.error('Rozi could not save that', { description: errorText(e) });
    } finally {
      setBusy(null);
    }
  };
  const removeKey = async () => {
    const ok = await confirm({ title: 'Remove the search key?', description: 'Agents cannot search until you add a key again.', confirmLabel: 'Remove key', cancelLabel: 'Keep it', tone: 'danger' });
    if (!ok) return;
    load(await call(webChannels.searchSave, { provider: null, apiKey: '' }));
  };
  const runTest = async () => {
    setBusy('test');
    const r = await call(webChannels.searchTest);
    setTest(r.ok ? { ok: true, text: `It works: ${r.count} results.` } : { ok: false, text: r.error ?? 'It did not work.' });
    load(await call(webChannels.searchGet));
    setBusy(null);
  };
  return (
    <Section title="Web search" description="Agents search the web with your own search service. Rozi never scrapes Google or other search engines.">
      <Row title="Search service" text={provider === 'tavily' ? 'Tavily. A free key gives about 1,000 searches a month. Make one at tavily.com.' : provider === 'searxng' ? 'A SearXNG that you run yourself. JSON answers must be on in its settings.' : 'Off. Agents cannot search the web.'}>
        <Segmented<'off' | 'tavily' | 'searxng'>
          ariaLabel="Search service"
          value={provider}
          onChange={setProvider}
          options={[
            { value: 'off', label: 'Off' },
            { value: 'tavily', label: 'Tavily key' },
            { value: 'searxng', label: 'My SearXNG' },
          ]}
        />
      </Row>
      {provider === 'tavily' ? (
        <Row title="Tavily key" text={v.keyLost ? 'Rozi could not open the saved key. Enter it again.' : v.hasKey ? 'A key is saved. Rozi seals it and never shows it again. Type a new one to replace it.' : 'No key yet.'}>
          <Input type="password" autoComplete="off" spellCheck={false} aria-label="Tavily key" className="w-64" placeholder={v.hasKey ? 'Saved' : 'tvly-...'} value={key} onChange={(e) => setKey(e.target.value)} data-testid="search-key" />
        </Row>
      ) : null}
      {provider === 'searxng' ? (
        <Row title="SearXNG address" text="For example http://127.0.0.1:8888">
          <Input aria-label="SearXNG address" className="w-64" value={url} onChange={(e) => setUrl(e.target.value)} data-testid="search-url" />
        </Row>
      ) : null}
      <Row title="Searches a day" text={`Used today: ${v.usedToday} of ${v.dailyLimit}. This keeps a free plan from running out.`}>
        <Input aria-label="Searches a day" inputMode="numeric" className="w-24 text-right tabular-nums" value={limit} onChange={(e) => setLimit(e.target.value)} data-testid="search-limit" />
      </Row>
      <div className="flex flex-wrap items-center gap-2 pt-2">
        <Button size="sm" onClick={() => void save()} loading={busy === 'save'} disabled={!!busy} data-testid="search-save">
          Save
        </Button>
        <Button size="sm" variant="outline" onClick={() => void runTest()} loading={busy === 'test'} disabled={!!busy || !v.provider} data-testid="search-test">
          Test
        </Button>
        {v.hasKey ? (
          <Button size="sm" variant="ghost" onClick={() => void removeKey()} disabled={!!busy} data-testid="search-remove">
            Remove key
          </Button>
        ) : null}
        {test ? (
          <span className={test.ok ? 'text-[13px] text-success' : 'text-[13px] text-danger'} data-testid="search-test-result">
            {test.text}
          </span>
        ) : null}
      </div>
    </Section>
  );
}

/** The owner's Gumroad access token (TASK-142). Sealed in main; it never comes back to the page. */
function GumroadSection() {
  const [v, setV] = useState<GumroadView | null>(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void call(listingsChannels.gumroadGet).then(setV);
  }, []);
  if (!v) return null;
  const save = async (t: string) => {
    setBusy(true);
    try {
      setV(await call(listingsChannels.gumroadSave, { token: t }));
      setToken('');
      toast.success(t ? 'Gumroad token saved' : 'Gumroad token removed');
    } catch (e) {
      toast.error('Rozi could not save that', { description: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Gumroad" description="Rozi makes UNPUBLISHED product drafts on your Gumroad by its API. A product goes live only after your yes on the Approvals page. Rozi never uses a browser on Gumroad.">
      <Row
        title="Access token"
        text={v.tokenLost ? 'Rozi could not open the saved token. Enter it again.' : v.hasToken ? 'A token is saved. Rozi seals it and never shows it again.' : 'On Gumroad: Settings, Advanced, Applications. Make an application, then "Generate access token". Paste it here.'}
      >
        <Input type="password" autoComplete="off" spellCheck={false} aria-label="Gumroad access token" className="w-64" placeholder={v.hasToken ? 'Saved' : 'Access token'} value={token} onChange={(e) => setToken(e.target.value)} data-testid="gumroad-token" />
      </Row>
      <div className="flex flex-wrap items-center gap-2 pt-2">
        <Button size="sm" onClick={() => void save(token.trim())} loading={busy} disabled={busy || !token.trim()} data-testid="gumroad-save">
          Save
        </Button>
        {v.hasToken ? (
          <Button size="sm" variant="ghost" onClick={() => void save('')} disabled={busy} data-testid="gumroad-remove">
            Remove token
          </Button>
        ) : null}
      </div>
    </Section>
  );
}

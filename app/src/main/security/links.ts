/**
 * Hosts the app may open in the system browser without asking.
 * Any other https link asks the owner first; other schemes are dropped.
 * Phase 1 list: AI provider consoles and docs. Later tasks add store and payout hosts.
 */
const ALLOWED_HOSTS = [
  'anthropic.com',
  'claude.ai',
  'claude.com',
  'openrouter.ai',
  'platform.openai.com',
  'aistudio.google.com',
  'console.groq.com',
  'platform.deepseek.com',
  'console.x.ai',
  'cerebras.ai',
  'mistral.ai',
  'ollama.com',
  'github.com',
  // Gmail link (TASK-038): Google's sign-in page and the owner's Google Cloud console.
  'accounts.google.com',
  'console.cloud.google.com',
];

export type LinkVerdict = 'open' | 'ask' | 'block';

export function classifyLink(raw: string): { verdict: LinkVerdict; host: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { verdict: 'block', host: '' };
  }
  if (url.protocol !== 'https:' || url.username || url.password) return { verdict: 'block', host: url.hostname };
  const host = url.hostname.toLowerCase();
  const known = ALLOWED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  return { verdict: known ? 'open' : 'ask', host };
}

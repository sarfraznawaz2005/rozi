import { COUNTRY_CODES, type Country } from '@shared/ipc/setup';

/** Country names in English, sorted. Used by the setup wizard and Settings. */
const names = new Intl.DisplayNames(['en'], { type: 'region' });
export const COUNTRIES = COUNTRY_CODES.map((code) => ({ code, name: names.of(code) ?? code })).sort((a, b) => a.name.localeCompare(b.name));
export const COUNTRY_NAMES = COUNTRIES.map((c) => c.name);
const byName = new Map(COUNTRIES.map((c) => [c.name, c.code]));
export const codeOf = (name: string): Country | null => byName.get(name) ?? null;
export const nameOf = (code: Country | null): string => (code ? (names.of(code) ?? code) : '');

/** Text for the Payoneer confirm, shared by the wizard and Settings. */
export const PAYONEER_CONFIRM = {
  title: 'Turn on Payoneer?',
  description:
    'Payoneer can charge a yearly fee when an account has little activity. Earlier sources show $29.95 a year. Check the current fee on the Payoneer website before you open an account.',
  confirmLabel: 'Turn on',
};

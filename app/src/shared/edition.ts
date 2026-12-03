/**
 * Which Rozi is this? Set at build time with ROZI_EDITION (electron.vite.config.ts).
 * - personal: the owner's build. It has the Claude subscription (SubscriptionRunner).
 * - public:   for other people. API key providers only; the Claude Agent SDK is not in it.
 * Tests and dev runs are personal unless ROZI_EDITION=public.
 */
declare const __ROZI_EDITION__: string | undefined;

export type Edition = "personal" | "public";
export const EDITION: Edition = typeof __ROZI_EDITION__ !== "undefined" && __ROZI_EDITION__ === "public" ? "public" : "personal";
export const HAS_SUBSCRIPTION = EDITION === "personal";

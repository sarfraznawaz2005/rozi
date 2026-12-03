// Minimal local types for turndown 7 (no @types package installed).
declare module 'turndown' {
  export default class TurndownService {
    constructor(options?: Record<string, unknown>);
    turndown(html: string): string;
  }
}

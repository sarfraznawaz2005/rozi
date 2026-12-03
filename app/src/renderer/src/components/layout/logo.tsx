import { useId } from 'react';

/** App mark: a rounded tile with a coin and a small rising line, "daily earnings" (روزی). */
export function Logo({ size = 24 }: { size?: number }) {
  const id = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}-g`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="oklch(0.66 0.16 160)" />
          <stop offset="1" stopColor="oklch(0.52 0.15 175)" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="8" fill={`url(#${id}-g)`} />
      <circle cx="14" cy="17" r="7" fill="none" stroke="#fff" strokeWidth="2.2" />
      <path d="M12.2 14.2h3.1a1.6 1.6 0 0 1 0 3.2h-3.1v-3.2zm0 3.2l3.6 3" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M21 11.5l3-3.2 2.5 2.4" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" opacity=".9" />
    </svg>
  );
}

/* Status vocabulary as data — the §5 rendering matrix (SPEC-FE §4.6/§9.4,
 * SPEC-UIUX §5/§12). Every state pairs its color treatment with an icon and a
 * text label (color is never the sole carrier), and every enum token pairs
 * with its §12 human phrase. Zero-JS register: inline Lucide SVGs only,
 * never emoji. */

export type StatusKind = 'success' | 'info' | 'warning' | 'error' | 'neutral' | 'replay';

export interface StatusClass {
  /** Tailwind chip classes for the kind — token utilities only, no raw colors. */
  chip: string;
  /** Inline Lucide SVG markup (24×24, stroke currentColor). */
  icon: string;
  /** Human label shown beside the icon. */
  label: string;
}

const svg = (body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

// Lucide icon paths (ISC-licensed icon set, inlined for the zero-JS register).
export const LUCIDE_ICONS = {
  'circle-check': svg('<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>'),
  'circle-help': svg(
    '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
  ),
  'triangle-alert': svg(
    '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  ),
  'circle-x': svg('<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>'),
  'circle-minus': svg('<circle cx="12" cy="12" r="10"/><path d="M8 12h8"/>'),
  history: svg(
    '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
  ),
} as const;

export type LucideIconName = keyof typeof LUCIDE_ICONS;

const CHIP: Record<StatusKind, string> = {
  success: 'bg-success-soft-bg text-success-default-content border-success-emphasis-bg',
  info: 'bg-info-soft-bg text-info-default-content border-info-emphasis-bg',
  warning: 'bg-warning-soft-bg text-warning-default-content border-warning-emphasis-bg',
  error: 'bg-error-soft-bg text-error-default-content border-error-emphasis-bg',
  neutral: 'bg-info-soft-bg text-content-subtle border-border-default',
  replay: 'bg-replay/10 text-replay border-replay',
};

export const STATUS_CLASS: Record<StatusKind, StatusClass> = {
  success: {
    chip: CHIP.success,
    icon: LUCIDE_ICONS['circle-check'],
    label: 'Context sufficient',
  },
  info: { chip: CHIP.info, icon: LUCIDE_ICONS['circle-help'], label: 'Cause unknown' },
  warning: {
    chip: CHIP.warning,
    icon: LUCIDE_ICONS['triangle-alert'],
    label: 'Insufficient evidence',
  },
  error: { chip: CHIP.error, icon: LUCIDE_ICONS['circle-x'], label: 'Operational failure' },
  neutral: { chip: CHIP.neutral, icon: LUCIDE_ICONS['circle-minus'], label: 'Quiet tick' },
  replay: { chip: CHIP.replay, icon: LUCIDE_ICONS.history, label: 'Replay' },
};

/** §5 matrix as data: chip classes + icon + text label for every state. */
export function statusClass(kind: StatusKind): StatusClass {
  return STATUS_CLASS[kind];
}

/** §12 human-phrase table — enum token + human phrase everywhere. */
export const STATUS_PHRASES: Record<string, string> = {
  RPC_UNVERIFIED: 'independent onchain verification unavailable',
  STALE_DATA: 'required data exceeded its freshness limit',
  COVERAGE_INSUFFICIENT: 'candle coverage was incomplete',
  THIN_LIQUIDITY: 'pool liquidity is below the configured floor',
  IDENTITY_MISMATCH: 'provider identity disagreed with the pre-registered target',
  POOL_UNSUPPORTED: 'the pre-registered pool was not offered by the provider',
  DEPENDENCY_UNAVAILABLE: 'market data provider unavailable',
  INTERNAL_ERROR: 'an internal error occurred',
  INSUFFICIENT_EVIDENCE: 'required evidence fields were missing or inconsistent',
  NO_CONFIGURED_MOVE: 'no configured move was found in closed 15-minute candles',
  CAUSE_UNKNOWN: 'the evidence does not support a defensible single cause',
};

/** TerminalFailure tokens only (SPEC-BE §6) — INSUFFICIENT_EVIDENCE is excluded. */
export const TERMINAL_FAILURES = [
  'IDENTITY_MISMATCH',
  'POOL_UNSUPPORTED',
  'STALE_DATA',
  'COVERAGE_INSUFFICIENT',
  'THIN_LIQUIDITY',
  'RPC_UNVERIFIED',
  'DEPENDENCY_UNAVAILABLE',
  'INTERNAL_ERROR',
] as const;

export type TerminalFailureCode = (typeof TERMINAL_FAILURES)[number];

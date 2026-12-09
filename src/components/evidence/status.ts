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

/* ---------------------------------------------------------------------------
 * Reader vocabulary (reader-first plan, Task 1)
 * ------------------------------------------------------------------------- */

/** Plain layer-1 label per entity enum code; unknown free-strings render verbatim. */
export const READER_LABELS: Record<string, string> = {
  // ObservationClass
  MARKET_OBSERVATION: 'market observation',
  POOL_OBSERVATION: 'pool observation',
  TRADE_OBSERVATION: 'trade observation',
  DERIVED_OBSERVATION: 'derived observation',
  CATEGORY_OBSERVATION: 'category observation',
  GLOBAL_OBSERVATION: 'global market observation',
  CHAIN_OBSERVATION: 'chain observation',
  PROVIDER_STATUS: 'provider status',
  // MissingDataCode
  PRESENT: 'present',
  NULL: 'absent',
  NOT_RETURNED: 'not returned',
  STALE: 'stale',
  // (QUIET_BASELINE shared with TimeRelation above; TRUNCATED shared with MissingDataCode above)
  TRUNCATED: 'truncated',
  UNSUPPORTED: 'unsupported',
  PROVIDER_ERROR: 'provider error',
  NOT_APPLICABLE: 'not applicable',
  INVALID_SCHEMA: 'unexpected shape',
  // TimeRelation
  BEFORE_MOVE: 'before the move',
  DURING_MOVE: 'during the move',
  AFTER_MOVE: 'after the move',
  TIME_UNKNOWN: 'time unknown',
  QUIET_BASELINE: 'quiet baseline',
  // CoverageState
  FULL: 'full',
  START_NOT_COVERED: 'start not covered',
  END_NOT_COVERED: 'end not covered',
  NO_TRADES_OBSERVED: 'no trades observed',
  // (QUIET_BASELINE shared with TimeRelation above)
  // HypothesisType
  TOKEN_SPECIFIC_REPORT: 'token-specific report',
  CATEGORY_CONTEXT: 'category context',
  BROAD_MARKET_CONTEXT: 'broad market context',
  POOL_ACTIVITY_CONTEXT: 'pool activity context',
  LIQUIDITY_CONTEXT: 'liquidity context',
  ANOMALOUS_TRADE_CONTEXT: 'anomalous trade context',
  ATTENTION_CONTEXT: 'attention context',
  UNKNOWN: 'unknown',
};

/** `READER_LABELS[code] ?? code` — an unknown free-string renders verbatim, never hidden. */
export function readerLabel(code: string): string {
  const label = Object.hasOwn(READER_LABELS, code) ? READER_LABELS[code] : undefined;
  return label ?? code;
}

/** Closed citation-chip labels; first substring hit wins (`trades` before `pools`: a trades URL contains both). */
export const SOURCE_LABELS: Record<string, string> = {
  '/market_chart': 'CoinGecko price series',
  '/news': 'CoinGecko news',
  '/insights': 'CoinGecko insights',
  trades: 'GeckoTerminal trades',
  pools: 'GeckoTerminal pool',
};

export function sourceLabel(endpoint?: string, subject?: string): string {
  if (endpoint) {
    for (const [needle, label] of Object.entries(SOURCE_LABELS)) {
      if (endpoint.includes(needle)) return label;
    }
  }
  return subject ?? 'source detail';
}

/** Plain stage name per RunStage, consumed by RunTimelineStrip tooltips/aria-labels. */
export const STAGE_LABELS: Record<string, string> = {
  TRIGGERED: 'scheduled tick fired',
  RESOLVED: 'target resolved',
  ACQUIRED_BASE: 'market data acquired',
  MOVE_CLASSIFIED: 'move classified',
  ACQUIRED_WINDOW: 'trade window acquired',
  VERIFIED: 'on-chain state verified',
  CLASSIFIED: 'sufficiency classified',
  NARRATED: 'note composed',
  PUBLISHED: 'published',
  COMPLETED: 'completed',
  RECOVERING: 'recovering',
};

/** Input to the run front door's one-sentence outcome. */
export interface OutcomeInput {
  lifecycle: 'RUNNING' | 'SUCCEEDED' | 'FAILED';
  verdict: string | null;
  terminalFailure?: string;
  causeUnknown?: boolean;
  quiet: boolean;
  sourcesMissing?: boolean;
}

/** Failure-sentence table — one exact sentence per TERMINAL_FAILURES token. */
const FAILURE_SENTENCES: Record<string, string> = {
  IDENTITY_MISMATCH:
    'The run resolved a market that disagreed with the pre-registered target, so it stopped and published no explanatory note.',
  POOL_UNSUPPORTED:
    'The provider did not offer the pre-registered pool, so the run stopped and published no explanatory note.',
  DEPENDENCY_UNAVAILABLE:
    'The market data provider was unreachable, so this run published only a status record.',
  STALE_DATA: "The run's data was too stale to trust, so no explanatory note was published.",
  COVERAGE_INSUFFICIENT:
    'Candle coverage for the window was incomplete, so no explanatory note was published.',
  THIN_LIQUIDITY:
    'Pool liquidity sat below the configured floor, so no explanatory note was published.',
  RPC_UNVERIFIED: 'This run could not verify its RPC evidence, so no note was published.',
  INTERNAL_ERROR: 'The run hit an internal error and published no explanatory note.',
};

const MOVE_SENTENCE =
  'A configured move was found — the note below states what changed, and leaves the cause explicitly unknown.';
const SOURCES_MISSING_SENTENCE =
  ' News and social sources were unavailable, and the note discloses it.';

/** The run front door's one-sentence outcome — exactly one sentence per typed state. */
export function outcomeSentence(input: OutcomeInput): string {
  if (input.lifecycle === 'RUNNING') return 'Run in progress — nothing is published yet.';
  if (input.lifecycle === 'FAILED') {
    const failureSentence =
      input.terminalFailure && Object.hasOwn(FAILURE_SENTENCES, input.terminalFailure)
        ? FAILURE_SENTENCES[input.terminalFailure]
        : undefined;
    if (failureSentence) return failureSentence;
    return 'This run ended without reaching a verdict, so no explanatory note was published.';
  }
  if (input.verdict === 'INSUFFICIENT_EVIDENCE') {
    return 'This run could not gather enough required evidence, so it published a status note instead of an explanation.';
  }
  if (input.verdict === 'CONTEXT_SUFFICIENT') {
    if (input.quiet) {
      return 'No configured move was found in closed 15-minute candles — the run published a quiet baseline status.';
    }
    return input.sourcesMissing ? MOVE_SENTENCE + SOURCES_MISSING_SENTENCE : MOVE_SENTENCE;
  }
  return 'This run ended without reaching a verdict, so no explanatory note was published.';
}

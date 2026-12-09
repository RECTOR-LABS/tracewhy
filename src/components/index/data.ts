/* Runs-index data layer (Task 54; SPEC-FE §9.1 island contract): the SSR page
 * composes every string the island renders from the Task 42 index projection
 * — the island receives serialized props only and never touches the API
 * surface (SPEC copy composes here, in the data layer). */

import type { RunsIndexEntry } from '../../lib/public/load';

/** One published tracker state: a dimension name and its status token. The
 * shape is the Task 49 RunTimelineStrip `states` shape — the island Tracker
 * row consumes the same data contract. */
export interface TrackerState {
  dim: string;
  token: string;
}

/** §12 human phrases for the run-level tokens the index composes. */
const TOKEN_LABEL: Record<string, string> = {
  RUNNING: 'running',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  SENT: 'sent to channel',
  PENDING: 'delivery pending',
  NOT_SENT: 'quiet, nothing configured moved',
  LLM_ACCEPTED: 'note accepted',
  LLM_REJECTED: 'note rejected',
  FALLBACK: 'fallback note',
};

export function tokenLabel(token: string): string {
  return TOKEN_LABEL[token] ?? token;
}

/**
 * The run-level tracker states for one index entry, in dimension order:
 * narration → publish → delivery. Every dim present in the projection gets a
 * block; quiet delivery (`NOT_SENT`) renders the gray-blue quiet block, per
 * the Task 49 strip contract. There are no per-stage blocks and no per-step
 * score deltas — the §14 amendment is not planned.
 */
export function runTrackerStates(entry: RunsIndexEntry): TrackerState[] {
  const states: TrackerState[] = [];
  if (entry.narration_status !== null) {
    states.push({ dim: 'narration', token: entry.narration_status });
  }
  states.push({ dim: 'publish', token: entry.lifecycle });
  states.push({ dim: 'delivery', token: entry.delivery_status });
  return states;
}

/**
 * The replay framing badge for one entry. There are no delta badges: the
 * index projection publishes no delivery-transition pair and no
 * replay-vs-original timestamps, so no numeric delta exists to render (§14
 * amendment not planned) — the badge carries the replay mode framing only.
 */
export function replayBadge(entry: RunsIndexEntry): { label: string } | null {
  if (entry.mode === 'REPLAY') return { label: 'replay' };
  return null;
}

/** The status triage filter, URL-serialized (SPEC-UIUX §9 multi-value triage). */
export interface FilterState {
  /** Filter-select: the run lifecycle (ALL passes everything through). */
  lifecycle: string;
  /** Multi-value input: comma-separated delivery statuses to include. */
  delivery: string[];
}

export const LIFECYCLE_OPTIONS = ['ALL', 'RUNNING', 'SUCCEEDED', 'FAILED'] as const;

export const DELIVERY_OPTIONS = ['SENT', 'PENDING', 'FAILED', 'NOT_SENT'] as const;

export function defaultFilter(): FilterState {
  return { lifecycle: 'ALL', delivery: [] };
}

/** Parses `location.search` into the filter state; unknown values fall back to defaults. */
export function filterFromSearch(search: string): FilterState {
  const params = new URLSearchParams(search);
  const lifecycle = params.get('status') ?? 'ALL';
  const delivery = (params.get('delivery') ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => (DELIVERY_OPTIONS as readonly string[]).includes(value));
  return {
    lifecycle: (LIFECYCLE_OPTIONS as readonly string[]).includes(lifecycle) ? lifecycle : 'ALL',
    delivery,
  };
}

/** Serializes the filter state back to a query string (empty string at defaults). */
export function filterToSearch(filter: FilterState): string {
  const params = new URLSearchParams();
  if (filter.lifecycle !== 'ALL') params.set('status', filter.lifecycle);
  if (filter.delivery.length > 0) params.set('delivery', filter.delivery.join(','));
  return params.toString();
}

/** The triage predicate: which entries survive the filter. */
export function matchesFilter(entry: RunsIndexEntry, filter: FilterState): boolean {
  if (filter.lifecycle !== 'ALL' && entry.lifecycle !== filter.lifecycle) return false;
  if (filter.delivery.length > 0 && !filter.delivery.includes(entry.delivery_status)) return false;
  return true;
}

export function applyFilter(entries: RunsIndexEntry[], filter: FilterState): RunsIndexEntry[] {
  return entries.filter((entry) => matchesFilter(entry, filter));
}

/* ---------------------------------------------------------------------------
 * Reader-first (Task 5): the plain one-liner per run.
 * ------------------------------------------------------------------------- */

/**
 * Plain layer-1 phrase per terminal-failure code, local to the island
 * project (the island must not import `.astro`-coupled modules — plan
 * boundary decision). Keyed by the projection's `terminal_failure` union,
 * which `RunsIndexEntrySchema` derives from `TerminalFailure.optional()`,
 * so the record is compile-time exhaustive over every code the index can
 * show; wording mirrors the §12 table in the evidence module.
 */
const PLAIN_PHRASES: Record<NonNullable<RunsIndexEntry['terminal_failure']>, string> = {
  IDENTITY_MISMATCH: 'provider identity disagreed with the pre-registered target',
  POOL_UNSUPPORTED: 'the pre-registered pool was not offered by the provider',
  STALE_DATA: 'required data exceeded its freshness limit',
  COVERAGE_INSUFFICIENT: 'candle coverage was incomplete',
  THIN_LIQUIDITY: 'pool liquidity is below the configured floor',
  RPC_UNVERIFIED: 'independent onchain verification unavailable',
  DEPENDENCY_UNAVAILABLE: 'market data provider unavailable',
  INTERNAL_ERROR: 'an internal error occurred',
};

/**
 * One plain sentence per run — the index row's only outcome surface
 * (reader-first Task 5; replaces the `verdict: {enum}` line). Composed from
 * the entry's existing fields only. The §22 delivery rule makes a LIVE
 * sufficient run that never qualified for a push a quiet tick: pushes fire
 * only on move/failure runs. A REPLAY run never reads quiet — every
 * non-RUNNING line carries the recorded-evidence framing.
 */
export function runOneLiner(entry: RunsIndexEntry): string {
  if (entry.lifecycle === 'RUNNING') return 'Run in progress.';
  let line: string;
  if (entry.lifecycle === 'FAILED') {
    line = entry.terminal_failure
      ? `Failed — ${PLAIN_PHRASES[entry.terminal_failure]}.`
      : 'Failed — stopped before publishing a note.';
  } else if (entry.sufficiency_verdict === 'NOT_EVALUATED') {
    line = 'Stopped before a verdict — no explanatory note.';
  } else if (entry.sufficiency_verdict === 'INSUFFICIENT_EVIDENCE') {
    line = 'Insufficient evidence — status note only.';
  } else if (entry.delivery_status === 'NOT_SENT') {
    line = 'Quiet tick — no configured move; baseline published.';
  } else {
    line = 'Configured move found — evidence note published; the cause is left open.';
  }
  return entry.mode === 'REPLAY' ? `Replay — recorded evidence, not live. ${line}` : line;
}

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
 * The delta badge for one entry — only where a published pair exists in the
 * index projection. The index projection publishes no delivery-transition
 * pair and no replay-vs-original timestamps, so there is no badge to render
 * (§14 amendment not planned); the replay framing itself stays the Badge.
 */
export function deltaBadge(entry: RunsIndexEntry): { label: string; kind: 'replay' } | null {
  if (entry.mode === 'REPLAY') return { label: 'replay', kind: 'replay' };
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

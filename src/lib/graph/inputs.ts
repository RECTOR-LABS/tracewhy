/**
 * Graph input normalization (plan Task 31; SPEC-BE §12.1, §12.2, §13, §15).
 *
 * `buildGraphInputs` turns one run's acquired evidence into the hashable
 * graph parts: observations (the §12.1 classes), events (§12.2, exactly one
 * TIME_RELATION each), chain facts (verifier passthrough), and §15
 * missing-data records.
 *
 * Determinism contract (FR-05, Task 32's graph hash consumes this output):
 * - Fact IDs `F-0001`… are assigned ascending over a content sort
 *   (class → subject → as_of → value → unit → call IDs → formula), so any
 *   key-order permutation of the input yields identical arrays.
 * - Event IDs are content-derived (`EV-` + 16 hex of the canonical content
 *   hash over sanitized text), so re-acquiring the same item keeps its id
 *   while sanitization changes are tracked by `content_hash`.
 * - Derived observations are exactly this set, each carrying its formula
 *   (with declared `fmt` places and ROUND_HALF_UP) and the fact IDs it was
 *   computed from: move-interval cumulative return (8 places), reserve
 *   ratio (12), ratio change % (8), category 24h change (6), global 24h
 *   market-cap/volume changes (6). All arithmetic goes through the shared
 *   `DECIMAL` clone — decimal strings in, decimal strings out, never floats.
 *
 * Caller contracts consumed here (wired by Tasks 32/36/37):
 * - Context observations carry their §12.1 class and a decimal-string
 *   `value`; category 24h change uses subject
 *   `category:{slug}:market_cap_change_24h`, global changes use subjects
 *   `global:market_cap_change_percentage_24h_usd` /
 *   `global:volume_change_percentage_24h_usd`.
 * - Chain facts use the Task 27 verifier fact IDs (`chain_pool_account`,
 *   `chain_reserve_x`, `chain_reserve_y`, `chain_jup_mint`, …) and pass
 *   through unchanged.
 * - `liquidityPrior.status === 'EMITTED'` marks a qualifying prior (§12.4);
 *   any other value is a rejection reason and suppresses the ratio-change
 *   observation.
 * - Recent CoinGecko market-layer values (market/category/global classes
 *   with `as_of` within the two-day revision window, §13) are forced
 *   `provisional`.
 */

import policy from '../../../scripts/gate/policy.json';
import type { TargetConfig } from '../../config/target';
import { canonicalHash } from '../canonical';
import type { MoveClassification } from '../classifier/move';
import { DECIMAL, fmt } from '../decimal';
import type {
  Acquisition,
  ChainEvidence,
  Event,
  FreshnessAssessment,
  LiquidityPrior,
  MissingDataRecord,
  MoveInterval,
  Observation,
  Run,
  TradeCoverage,
} from '../entities';

/** zod enum values in entities; these are their member types. */
type TimeRelation = Event['time_relation'];
type ObservationClass = Observation['class'];

const MAX_EXCERPT_CHARS: number = policy.MAX_EXCERPT_CHARS;

/** SPEC-BE §13: market-chart values may be revised for up to two days. */
const MARKET_CHART_REVISION_WINDOW_MS = 48 * 60 * 60 * 1000;

/** Native WSOL quote mint decimals (constant on Solana). */
const SOL_DECIMALS = 9;

export type GraphInput = {
  runId: string;
  tickTime: Date;
  config: TargetConfig;
  acquisitions: Acquisition[];
  move: MoveClassification;
  coverage: TradeCoverage | null;
  chainFacts: ChainEvidence[];
  freshness: FreshnessAssessment[];
  liquidityPrior: LiquidityPrior | null;
  news: Event[];
  insights: Event[];
  categoryContext: Observation[];
  globalContext: Observation[];
  trending: Observation | null;
  topMovers: Observation | null;
  /**
   * §6 terminal failure already decided upstream (Task 36's stage machine).
   * Omitted/null derives the codes `deriveHardFailure` can decide from the
   * inputs; a caller-decided code wins so pre-classification failures
   * (`IDENTITY_MISMATCH`, `POOL_UNSUPPORTED`, `DEPENDENCY_UNAVAILABLE`,
   * `THIN_LIQUIDITY`) still assemble an honest `NOT_EVALUATED` graph for
   * their operational note.
   */
  hardFailure?: Exclude<Run['terminal_failure'], undefined> | null;
};

export type GraphInputs = {
  observations: Observation[];
  events: Event[];
  chainFacts: ChainEvidence[];
  missing: MissingDataRecord[];
};

/** Observation under construction; fact IDs are assigned at the end. */
interface ObservationDraft {
  class: ObservationClass;
  subject: string;
  value: string;
  unit: string;
  window_start?: string;
  window_end?: string;
  as_of: string;
  source_call_ids: string[];
  derivation_formula?: string;
  /** Final fact IDs cited from outside this draft list (chain fact IDs). */
  derivation_input_ids?: string[];
  /** Drafts cited from this same list; resolved to fact IDs post-assign. */
  derivation_input_drafts?: ObservationDraft[];
  provisional: boolean;
  stale: boolean;
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// Deterministic ordering
// ---------------------------------------------------------------------------

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareDrafts(a: ObservationDraft, b: ObservationDraft): number {
  return (
    compareStrings(a.class, b.class) ||
    compareStrings(a.subject, b.subject) ||
    compareStrings(a.as_of, b.as_of) ||
    compareStrings(a.value, b.value) ||
    compareStrings(a.unit, b.unit) ||
    compareStrings(a.source_call_ids.join('\u0000'), b.source_call_ids.join('\u0000')) ||
    compareStrings(a.derivation_formula ?? '', b.derivation_formula ?? '')
  );
}

function compareEvents(a: Event, b: Event): number {
  return (
    compareStrings(a.class, b.class) ||
    compareStrings(a.event_time ?? '\uFFFF', b.event_time ?? '\uFFFF') ||
    compareStrings(a.event_id, b.event_id)
  );
}

function compareMissing(a: MissingDataRecord, b: MissingDataRecord): number {
  return (
    compareStrings(a.code, b.code) ||
    compareStrings(a.subject, b.subject) ||
    compareStrings(a.detail ?? '', b.detail ?? '')
  );
}

// ---------------------------------------------------------------------------
// Source-text sanitization (SPEC-BE §16: untrusted, bounded, labeled)
// ---------------------------------------------------------------------------

/** Strips HTML tags and control characters, collapses whitespace, caps length. */
function sanitizeSourceText(text: string): string {
  return text
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_EXCERPT_CHARS);
}

// ---------------------------------------------------------------------------
// Time relations (§12.2: exactly one per event; never fabricated)
// ---------------------------------------------------------------------------

function timeRelation(
  eventTime: string | null,
  interval: MoveInterval | null,
  tickTime: Date,
  quietBaselineMinutes: number,
): TimeRelation {
  if (eventTime === null) return 'TIME_UNKNOWN';
  const t = Date.parse(eventTime);
  // An unparsable provider time is unknown time — never a fabricated instant.
  if (Number.isNaN(t)) return 'TIME_UNKNOWN';
  if (interval === null) {
    const quietStartMs = tickTime.getTime() - quietBaselineMinutes * 60_000;
    return t >= quietStartMs && t <= tickTime.getTime() ? 'QUIET_BASELINE' : 'TIME_UNKNOWN';
  }
  const moveStart = Date.parse(interval.move_start);
  const moveEnd = Date.parse(interval.move_end);
  if (t < moveStart) return 'BEFORE_MOVE';
  if (t <= moveEnd) return 'DURING_MOVE';
  return 'AFTER_MOVE';
}

function normalizeEvent(ev: Event, relation: TimeRelation): Event {
  const title = sanitizeSourceText(ev.title);
  const description = ev.description === undefined ? undefined : sanitizeSourceText(ev.description);
  const contentHash = canonicalHash({
    class: ev.class,
    title,
    description: description ?? null,
    source_url: ev.source_url,
    event_time: ev.event_time,
    posted_at: ev.posted_at,
    related_coin_ids: [...ev.related_coin_ids],
  });
  return {
    ...ev,
    event_id: `EV-${contentHash.slice(0, 16)}`,
    title,
    ...(description === undefined ? {} : { description }),
    content_hash: contentHash,
    time_relation: relation,
    trust: 'UNTRUSTED_SOURCE_TEXT',
    source_text: true,
  };
}

// ---------------------------------------------------------------------------
// Base observations
// ---------------------------------------------------------------------------

const MARKET_LAYER_CLASSES: ReadonlySet<ObservationClass> = new Set([
  'MARKET_OBSERVATION',
  'CATEGORY_OBSERVATION',
  'GLOBAL_OBSERVATION',
]);

function contextDraft(obs: Observation, tickMs: number): ObservationDraft {
  const asOfMs = Date.parse(obs.as_of);
  const recent = !Number.isNaN(asOfMs) && Math.abs(tickMs - asOfMs) <= MARKET_CHART_REVISION_WINDOW_MS;
  return {
    class: obs.class,
    subject: obs.subject,
    value: obs.value,
    unit: obs.unit,
    ...(obs.window_start === undefined ? {} : { window_start: obs.window_start }),
    ...(obs.window_end === undefined ? {} : { window_end: obs.window_end }),
    as_of: obs.as_of,
    source_call_ids: [...obs.source_call_ids],
    provisional: obs.provisional || (MARKET_LAYER_CLASSES.has(obs.class) && recent),
    stale: obs.stale,
    truncated: obs.truncated,
  };
}

function providerDraft(acq: Acquisition): ObservationDraft {
  const value =
    acq.http_status !== undefined
      ? String(acq.http_status)
      : (acq.missing_reason ?? 'PROVIDER_ERROR');
  return {
    class: 'PROVIDER_STATUS',
    subject: acq.endpoint_template,
    value,
    unit: 'http_status',
    as_of: acq.data_as_of ?? acq.created_at,
    source_call_ids: [acq.call_id],
    provisional: false,
    stale: false,
    truncated: acq.truncated,
  };
}

// ---------------------------------------------------------------------------
// Derived observations (the exact Task 31 set)
// ---------------------------------------------------------------------------

function parseDecimal(text: string): InstanceType<typeof DECIMAL> | null {
  try {
    const value = new DECIMAL(text);
    return value.isFinite() ? value : null;
  } catch {
    return null;
  }
}

function decodedText(fact: ChainEvidence, key: string): string | null {
  const value = fact.decoded_fields[key];
  return typeof value === 'string' || typeof value === 'number' ? String(value) : null;
}

function decodedInteger(fact: ChainEvidence, key: string): number | null {
  const value = fact.decoded_fields[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** Verified facts only, keyed by the Task 27 verifier fact IDs. */
function verifiedById(chainFacts: readonly ChainEvidence[]): Map<string, ChainEvidence> {
  return new Map(
    chainFacts
      .filter((fact) => fact.verification_status === 'VERIFIED')
      .map((fact) => [fact.chain_fact_id, fact]),
  );
}

/** reserve_ratio = (raw_JUP / 10^jup_decimals) / (raw_SOL / 10^sol_decimals). */
function reserveRatioDraft(
  chainFacts: readonly ChainEvidence[],
): { draft: ObservationDraft; ratio: InstanceType<typeof DECIMAL> } | null {
  const byId = verifiedById(chainFacts);
  const pool = byId.get('chain_pool_account');
  const reserveX = byId.get('chain_reserve_x');
  const reserveY = byId.get('chain_reserve_y');
  const jupMint = byId.get('chain_jup_mint');
  if (pool === undefined || reserveX === undefined || reserveY === undefined || jupMint === undefined) {
    return null;
  }
  const jupSide = pool.decoded_fields['jup_side'];
  if (jupSide !== 'token_x' && jupSide !== 'token_y') return null;
  const jupReserve = jupSide === 'token_x' ? reserveX : reserveY;
  const solReserve = jupSide === 'token_x' ? reserveY : reserveX;
  const jupMintId = decodedText(pool, jupSide === 'token_x' ? 'token_x_mint' : 'token_y_mint');
  if (jupMintId === null || decodedText(jupReserve, 'mint') !== jupMintId) return null;
  const jupDecimals = decodedInteger(jupMint, 'decimals');
  if (jupDecimals === null) return null;
  const jupRawText = decodedText(jupReserve, 'amount');
  const solRawText = decodedText(solReserve, 'amount');
  if (jupRawText === null || solRawText === null) return null;
  const jupRaw = parseDecimal(jupRawText);
  const solRaw = parseDecimal(solRawText);
  if (jupRaw === null || solRaw === null || solRaw.isZero()) return null;

  const scale = (raw: InstanceType<typeof DECIMAL>, decimals: number): InstanceType<typeof DECIMAL> =>
    raw.div(new DECIMAL(10).pow(decimals));
  const ratio = scale(jupRaw, jupDecimals).div(scale(solRaw, SOL_DECIMALS));
  const cited = ['chain_pool_account', 'chain_reserve_x', 'chain_reserve_y', 'chain_jup_mint'];
  const draft: ObservationDraft = {
    class: 'DERIVED_OBSERVATION',
    subject: 'pool:reserve_ratio',
    value: fmt(ratio, 12),
    unit: 'ratio',
    as_of: cited
      .map((id) => byId.get(id)!.retrieved_at)
      .reduce((latest, time) => (time > latest ? time : latest)),
    source_call_ids: [],
    derivation_formula:
      'reserve_ratio = fmt((raw_JUP / 10^jup_decimals) / (raw_SOL / 10^sol_decimals), 12 places, ROUND_HALF_UP)',
    derivation_input_ids: cited,
    provisional: false,
    stale: false,
    truncated: false,
  };
  return { draft, ratio };
}

function cumulativeReturnDraft(move: MoveClassification, providersByCallId: Map<string, ObservationDraft>): ObservationDraft | null {
  const interval = move.interval;
  if (interval === null) return null;
  const cumulative = parseDecimal(interval.cumulative_return_extended);
  if (cumulative === null) return null;
  const citedDrafts = interval.source_call_ids
    .map((callId) => providersByCallId.get(callId))
    .filter((draft): draft is ObservationDraft => draft !== undefined);
  return {
    class: 'DERIVED_OBSERVATION',
    subject: 'move:cumulative_return_extended_pct',
    value: fmt(cumulative, 8),
    unit: 'percent',
    window_start: interval.move_start,
    window_end: interval.move_end,
    as_of: interval.move_end,
    source_call_ids: [...interval.source_call_ids],
    derivation_formula: `cumulative_return_extended_pct = fmt((Π(1 + r_i) − 1) × 100 over closes [${interval.move_start} … ${interval.move_end}], 8 places, ROUND_HALF_UP)`,
    ...(citedDrafts.length === 0 ? {} : { derivation_input_drafts: citedDrafts }),
    provisional: false,
    stale: false,
    truncated: false,
  };
}

function ratioChangeDraft(prior: LiquidityPrior, ratioDraft: ObservationDraft, ratio: InstanceType<typeof DECIMAL>): ObservationDraft | null {
  const priorRatio = parseDecimal(prior.prior_reserve_ratio);
  if (priorRatio === null || priorRatio.isZero()) return null;
  const changePct = ratio.minus(priorRatio).div(priorRatio).times(100);
  return {
    class: 'DERIVED_OBSERVATION',
    subject: 'pool:reserve_ratio_change_pct',
    value: fmt(changePct, 8),
    unit: 'percent',
    as_of: ratioDraft.as_of,
    source_call_ids: [],
    derivation_formula: `reserve_ratio_change_pct = fmt((current − prior) / prior × 100 with prior run ${prior.prior_run_id}, 8 places, ROUND_HALF_UP)`,
    derivation_input_drafts: [ratioDraft],
    provisional: false,
    stale: false,
    truncated: false,
  };
}

/** Re-renders one base observation's value at the declared places. */
function percentDerivedDraft(base: ObservationDraft, subject: string, sourceField: string, places: number): ObservationDraft | null {
  const value = parseDecimal(base.value);
  if (value === null) return null;
  return {
    class: 'DERIVED_OBSERVATION',
    subject,
    value: fmt(value, places),
    unit: 'percent',
    as_of: base.as_of,
    source_call_ids: [...base.source_call_ids],
    derivation_formula: `${subject} = fmt(${sourceField}, ${places} places, ROUND_HALF_UP)`,
    derivation_input_drafts: [base],
    provisional: base.provisional,
    stale: base.stale,
    truncated: base.truncated,
  };
}

// ---------------------------------------------------------------------------
// Missing-data records (§15 taxonomy; no null becomes zero)
// ---------------------------------------------------------------------------

function acquisitionRecords(acquisitions: readonly Acquisition[]): MissingDataRecord[] {
  const records: MissingDataRecord[] = [];
  for (const acq of acquisitions) {
    const failed = acq.http_status === undefined || acq.http_status >= 400;
    const flagged = acq.missing_reason !== undefined && acq.missing_reason !== 'PRESENT';
    if (!failed && !flagged) continue;
    const code =
      acq.missing_reason !== undefined && acq.missing_reason !== 'PRESENT'
        ? acq.missing_reason
        : 'PROVIDER_ERROR';
    records.push({
      code,
      subject: `acquisition:${acq.call_id}`,
      detail: `${acq.endpoint_template} http_status=${acq.http_status ?? 'absent'}`,
    });
  }
  return records;
}

function freshnessRecords(assessments: readonly FreshnessAssessment[]): MissingDataRecord[] {
  const records: MissingDataRecord[] = [];
  for (const assessment of assessments) {
    if (assessment.passed) continue;
    records.push({
      code: 'STALE',
      subject: `freshness:${assessment.field_group}`,
      detail: `provider_ts=${assessment.provider_timestamp ?? 'null'} lag=${assessment.measured_lag_seconds ?? 'null'}s limit=${assessment.applicable_limit_seconds}s`,
    });
  }
  return records;
}

function coverageRecords(coverage: TradeCoverage | null): MissingDataRecord[] {
  if (coverage === null || !coverage.truncated) return [];
  return [{ code: 'TRUNCATED', subject: 'trades', detail: `next_cursor=${coverage.next_cursor}` }];
}

function chainRecords(chainFacts: readonly ChainEvidence[]): MissingDataRecord[] {
  const records: MissingDataRecord[] = [];
  for (const fact of chainFacts) {
    if (fact.verification_status === 'VERIFIED') continue;
    records.push({
      code: 'PROVIDER_ERROR',
      subject: `chain:${fact.chain_fact_id}`,
      detail: fact.verification_error ?? 'rpc unverified',
    });
  }
  return records;
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

export function buildGraphInputs(input: GraphInput): GraphInputs {
  const tickMs = input.tickTime.getTime();
  const quietBaselineMinutes = input.config.trade_window_policy.quiet_baseline_minutes;
  const drafts: ObservationDraft[] = [];
  const invalidRecords: MissingDataRecord[] = [];

  // Caller-supplied context observations (market/category/global classes and
  // any other §12.1 class the caller carries), fact IDs reassigned here.
  for (const obs of [
    ...input.categoryContext,
    ...input.globalContext,
    ...(input.trending === null ? [] : [input.trending]),
    ...(input.topMovers === null ? [] : [input.topMovers]),
  ]) {
    drafts.push(contextDraft(obs, tickMs));
  }

  // Operational evidence — one PROVIDER_STATUS observation per acquisition.
  const providersByCallId = new Map<string, ObservationDraft>();
  for (const acq of input.acquisitions) {
    const draft = providerDraft(acq);
    providersByCallId.set(acq.call_id, draft);
    drafts.push(draft);
  }

  // Derived observations — exactly the Task 31 set, cited to their inputs.
  const cumulative = cumulativeReturnDraft(input.move, providersByCallId);
  if (cumulative !== null) drafts.push(cumulative);
  else if (input.move.interval !== null) {
    invalidRecords.push({
      code: 'INVALID_SCHEMA',
      subject: 'move:cumulative_return_extended_pct',
      detail: `cumulative return '${input.move.interval.cumulative_return_extended}' is not a decimal string`,
    });
  }

  const ratio = reserveRatioDraft(input.chainFacts);
  if (ratio !== null) drafts.push(ratio.draft);

  const prior = input.liquidityPrior;
  if (prior !== null && prior.status === 'EMITTED') {
    if (ratio === null) {
      invalidRecords.push({
        code: 'INVALID_SCHEMA',
        subject: 'pool:reserve_ratio_change_pct',
        detail: `liquidity prior ${prior.prior_run_id} emitted but verified reserve facts are unavailable`,
      });
    } else {
      const change = ratioChangeDraft(prior, ratio.draft, ratio.ratio);
      if (change !== null) drafts.push(change);
      else {
        invalidRecords.push({
          code: 'INVALID_SCHEMA',
          subject: 'pool:reserve_ratio_change_pct',
          detail: `prior reserve ratio '${prior.prior_reserve_ratio}' is not a usable decimal`,
        });
      }
    }
  }

  for (const base of drafts) {
    if (base.class !== 'CATEGORY_OBSERVATION' || !base.subject.endsWith(':market_cap_change_24h')) continue;
    const derived = percentDerivedDraft(
      base,
      `${base.subject.slice(0, -':market_cap_change_24h'.length)}:24h_change_pct`,
      'category.market_cap_change_24h',
      6,
    );
    if (derived === null) {
      invalidRecords.push({
        code: 'INVALID_SCHEMA',
        subject: base.subject,
        detail: `category change '${base.value}' is not a decimal string`,
      });
      continue;
    }
    drafts.push(derived);
  }

  const globalDerived: ReadonlyArray<readonly [subject: string, sourceField: string]> = [
    ['global:24h_market_cap_change_pct', 'global.market_cap_change_percentage_24h_usd'],
    ['global:24h_volume_change_pct', 'global.volume_change_percentage_24h_usd'],
  ];
  const globalSources = ['global:market_cap_change_percentage_24h_usd', 'global:volume_change_percentage_24h_usd'];
  for (const base of drafts) {
    if (base.class !== 'GLOBAL_OBSERVATION') continue;
    const sourceIndex = globalSources.indexOf(base.subject);
    if (sourceIndex === -1) continue;
    const [derivedSubject, sourceField] = globalDerived[sourceIndex]!;
    const derived = percentDerivedDraft(base, derivedSubject, sourceField, 6);
    if (derived === null) {
      invalidRecords.push({
        code: 'INVALID_SCHEMA',
        subject: base.subject,
        detail: `global change '${base.value}' is not a decimal string`,
      });
      continue;
    }
    drafts.push(derived);
  }

  // Assign fact IDs ascending over the content sort, then resolve citations.
  const ordered = [...drafts].sort(compareDrafts);
  const factIdByDraft = new Map<ObservationDraft, string>();
  ordered.forEach((draft, index) => {
    factIdByDraft.set(draft, `F-${String(index + 1).padStart(4, '0')}`);
  });
  const observations: Observation[] = ordered.map((draft) => {
    const cited = [
      ...(draft.derivation_input_ids ?? []),
      ...(draft.derivation_input_drafts ?? []).map((ref) => {
        const factId = factIdByDraft.get(ref);
        if (factId === undefined) throw new Error('derived observation cites a draft outside the graph');
        return factId;
      }),
    ];
    return {
      fact_id: factIdByDraft.get(draft)!,
      run_id: input.runId,
      class: draft.class,
      subject: draft.subject,
      value: draft.value,
      unit: draft.unit,
      ...(draft.window_start === undefined ? {} : { window_start: draft.window_start }),
      ...(draft.window_end === undefined ? {} : { window_end: draft.window_end }),
      as_of: draft.as_of,
      source_call_ids: draft.source_call_ids,
      ...(draft.derivation_formula === undefined ? {} : { derivation_formula: draft.derivation_formula }),
      ...(cited.length === 0 ? {} : { derivation_input_fact_ids: cited }),
      provisional: draft.provisional,
      stale: draft.stale,
      truncated: draft.truncated,
    };
  });

  const interval = input.move.interval;
  const events = [...input.news, ...input.insights]
    .map((ev) => normalizeEvent(ev, timeRelation(ev.event_time, interval, input.tickTime, quietBaselineMinutes)))
    .sort(compareEvents);

  const chainFacts = [...input.chainFacts].sort((a, b) => compareStrings(a.chain_fact_id, b.chain_fact_id));

  const seen = new Set<string>();
  const missing: MissingDataRecord[] = [];
  for (const record of [
    ...invalidRecords,
    ...acquisitionRecords(input.acquisitions),
    ...freshnessRecords(input.freshness),
    ...coverageRecords(input.coverage),
    ...chainRecords(input.chainFacts),
  ]) {
    const key = canonicalHash(record);
    if (seen.has(key)) continue;
    seen.add(key);
    missing.push(record);
  }
  missing.sort(compareMissing);

  return { observations, events, chainFacts, missing };
}

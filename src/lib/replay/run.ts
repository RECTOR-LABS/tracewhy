/**
 * Replay engine (Task 38; SPEC-BE §5 Replay semantics, §15 hash layers, §20
 * replay layer).
 *
 * `replayRun` re-derives a recorded run's graph and sufficiency from the
 * recorded bundle — raw provider bodies re-read from `artifacts` by the
 * acquisitions' raw hashes, the published canonical bytes, and the recorded
 * timestamps — and requires hash equality with the original `publications`
 * row before anything new is written. It receives no CoinGecko, RPC or
 * narration dependency at all: this module has no network path (§5 — replay
 * contacts no endpoint; the import surface is pure computation and the
 * database alone).
 *
 * Fail-closed contract: any integrity failure publishes nothing. The gates,
 * in order — serving bytes no longer hashing to their rows; the manifest no
 * longer reproducing the publication hash; a raw body no longer matching its
 * acquisition record (raw or re-derived canonical hash); recorded
 * acquisition metadata drifting from the manifest; target-config drift; the
 * stored graph no longer reproducing the publication graph hash; a
 * reconstructed move classification disagreeing with the recorded interval;
 * the reconstructed sufficiency document differing from the published one —
 * terminalize the replay run `FAILED`/`INTERNAL_ERROR`/`NOT_EVALUATED` and
 * report both hash checks as unmatched.
 *
 * On success the engine creates a new run with `mode='REPLAY'` and
 * `replay_of_run_id`, publishes its own bundle through the one atomic
 * publisher — the reconstructed graph bytes are content-addressed (identical
 * to the original's), the note is the deterministic fallback rendering plus
 * the §5 replay disclosure (original evidence window, original run
 * timestamp, replay instant, original run ID, `REPLAY — recorded evidence,
 * not live`, counting toward the §12.6 <170 note cap — the fallback planner
 * renders against the reduced budget) — increments `replay_count`, and never
 * touches the scheduler's
 * lease, active-run or last-publication pointers: a replay is not a current
 * publication and sends nothing (§5, §22).
 */

import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { loadTargetConfig, type TargetConfig } from '../../config/target';
import { canonicalHash, canonicalJson, rawHash } from '../canonical';
import { classifyMove, type CandleRow, type MoveClassification } from '../classifier/move';
import type { DbClient } from '../db/client';
import {
  ManifestSchema,
  NoteSchema,
  TerminalFailure,
  type FreshnessAssessment,
  type Note,
  type SentencePlan,
  type Sufficiency,
} from '../entities';
import {
  GRAPH_HASH_PLACEHOLDER,
  computeSufficiency,
  graphHashOf,
  type EvidenceGraph,
  type GraphParts,
} from '../graph/graph';
import { validateNoteText, validateSelection, type ModelSelection } from '../narration/validate';
import {
  SENTENCE_LIBRARY_VERSION,
  planFallbackSentencePlan,
  renderNote,
  renderPlannedSentence,
  type SentenceId,
} from '../notes/library';
import {
  publishRun,
  verifyPublication,
  type AcquisitionMeta,
  type PublishCandle,
  type PublicationVerification,
} from '../pipeline/publish';
import type { Clock } from '../scheduler/clock';

export type ReplayResult = {
  replayRunId: string;
  graphHashMatch: boolean;
  sufficiencyHashMatch: boolean;
};

export type ReplayRunInput = { replayOfRunId: string; clock: Clock };

/**
 * A fail-closed gate failure: the recorded bundle did not reproduce its
 * hashes. Never a crash — the replay run row records the failure and the
 * result reports the unmatched checks.
 */
class ReplayIntegrityError extends Error {
  constructor(detail: string) {
    super(`replay integrity failure: ${detail}`);
    this.name = 'ReplayIntegrityError';
  }
}

const REPLAY_BANNER = 'REPLAY — recorded evidence, not live.';

/** §12.6: the validator rejects notes at or over 170 words — the disclosure included. */
const MAX_NOTE_WORDS = 170;

/** The un-run classification (the stage machine's initial state). */
const UNCLASSIFIED_MOVE: MoveClassification = {
  status: 'COVERAGE_INSUFFICIENT',
  interval: null,
  eligibleCloses: 0,
  returnIntervals: 0,
};

/** Wire view of the recorded OHLCV body (the run cycle's exact shape). */
const OhlcvWireSchema = z.object({
  data: z.object({
    attributes: z.object({
      ohlcv_list: z.array(
        z.tuple([
          z.number(),
          z.number().nullable(),
          z.number().nullable(),
          z.number().nullable(),
          z.number().nullable(),
          z.number().nullable(),
        ]),
      ),
    }),
  }),
});

const HARD_FAILURE_REASON = /^hard failure ([A-Z_]+)$/;

/** §6 codes decidable strictly before MOVE_CLASSIFIED — the classifier never ran. */
const PRE_CLASSIFICATION_CODES: ReadonlyArray<string> = [
  'IDENTITY_MISMATCH',
  'POOL_UNSUPPORTED',
  'DEPENDENCY_UNAVAILABLE',
  'THIN_LIQUIDITY',
];

const decoder = new TextDecoder();

/** Narrows a libsql BLOB cell to bytes (the transport writes Uint8Array; some builds return ArrayBuffer). */
function asBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error('artifact cell is not a byte blob');
}

/**
 * CoinGecko wire timestamps are unix seconds (T6 capture); a millisecond
 * value (≥ 10¹²) passes through unchanged so a provider unit change surfaces
 * as an implausible instant instead of a silent mis-scale.
 */
function wireTsToMs(ts: number): number {
  return ts >= 1_000_000_000_000 ? ts : ts * 1000;
}

// ---------------------------------------------------------------------------
// Recorded-bundle reads
// ---------------------------------------------------------------------------

interface OriginalRun {
  runId: string;
  scheduleTick: string;
  scheduledAt: string;
  profile: string;
  targetConfigHash: string;
  lifecycle: string;
  terminalFailure: string | null;
  publicationHash: string;
  graphHash: string;
}

/** The run of record and its publication row; a missing either is caller misuse. */
async function readOriginalRun(db: DbClient, runId: string): Promise<OriginalRun> {
  const run = await db.execute({
    sql: `SELECT run_id, schedule_tick, scheduled_at, mode, profile, target_config_hash,
                 lifecycle, terminal_failure
          FROM runs WHERE run_id = ?`,
    args: [runId],
  });
  const row = run.rows[0];
  if (row === undefined) throw new Error(`replayRun: unknown run ${runId}`);
  if (String(row.mode) !== 'LIVE') throw new Error(`replayRun: run ${runId} is not a LIVE run`);
  const publication = await db.execute({
    sql: 'SELECT publication_hash, graph_hash FROM publications WHERE published_run_id = ?',
    args: [runId],
  });
  const publicationRow = publication.rows[0];
  if (publicationRow === undefined) {
    throw new Error(`replayRun: run ${runId} has no publication to replay`);
  }
  return {
    runId,
    scheduleTick: String(row.schedule_tick),
    scheduledAt: String(row.scheduled_at),
    profile: String(row.profile),
    targetConfigHash: String(row.target_config_hash),
    lifecycle: String(row.lifecycle),
    terminalFailure: row.terminal_failure === null ? null : String(row.terminal_failure),
    publicationHash: String(publicationRow.publication_hash),
    graphHash: String(publicationRow.graph_hash),
  };
}

interface RecordedBundle {
  graph: EvidenceGraph;
  manifest: z.infer<typeof ManifestSchema>;
  config: TargetConfig;
  acquisitionMeta: AcquisitionMeta[];
}

/**
 * Verifies the recorded bundle end to end and returns the canonical bytes
 * re-parsed: serving rows against their hashes and the publication hash
 * (`verifyPublication`), every raw body against its acquisition record with
 * its canonical form re-derived from the stored bytes, recorded acquisition
 * metadata against the manifest, and the target config against the run row.
 */
async function readRecordedBundle(db: DbClient, original: OriginalRun): Promise<RecordedBundle> {
  const serving: PublicationVerification = await verifyPublication(db, original.runId);
  if (!serving.ok) throw new ReplayIntegrityError(serving.reason);

  const config = loadTargetConfig(original.profile === 'demo' ? 'demo' : 'production');
  if (config.config_hash !== original.targetConfigHash) {
    throw new ReplayIntegrityError(
      `run targets config ${original.targetConfigHash} but the loaded config is ${config.config_hash}`,
    );
  }

  const acquisitions = await db.execute({
    sql: `SELECT call_id, endpoint_template, data_as_of, http_status, raw_sha256, canonical_sha256
          FROM acquisitions WHERE run_id = ? AND raw_sha256 IS NOT NULL ORDER BY rowid`,
    args: [original.runId],
  });
  const acquisitionMeta: AcquisitionMeta[] = [];
  for (const row of acquisitions.rows) {
    const callId = String(row.call_id);
    const rawSha256 = String(row.raw_sha256);
    const stored = await db.execute({ sql: 'SELECT bytes FROM artifacts WHERE sha256 = ?', args: [rawSha256] });
    const artifactRow = stored.rows[0];
    if (artifactRow === undefined) {
      throw new ReplayIntegrityError(`raw body ${rawSha256} absent from the artifact store (${callId})`);
    }
    const bytes = asBytes(artifactRow.bytes);
    if (rawHash(bytes) !== rawSha256) {
      throw new ReplayIntegrityError(`raw body bytes no longer match their recorded hash (${callId})`);
    }
    const canonicalSha256 = row.canonical_sha256;
    if (canonicalSha256 !== null) {
      let canonical: string;
      try {
        canonical = canonicalHash(JSON.parse(decoder.decode(bytes)));
      } catch {
        throw new ReplayIntegrityError(`raw body no longer parses as JSON (${callId})`);
      }
      if (canonical !== String(canonicalSha256)) {
        throw new ReplayIntegrityError(`raw body no longer parses to its recorded canonical form (${callId})`);
      }
    }
    acquisitionMeta.push({
      callId,
      endpoint: String(row.endpoint_template),
      dataAsOf: row.data_as_of === null ? null : String(row.data_as_of),
      status: row.http_status === null ? 0 : Number(row.http_status),
      rawSha256,
    });
  }

  const manifestRow = await db.execute({
    sql: `SELECT bytes FROM public_artifacts WHERE run_id = ? AND artifact_kind = 'manifest'`,
    args: [original.runId],
  });
  const manifestBytes = manifestRow.rows[0];
  if (manifestBytes === undefined) throw new ReplayIntegrityError('no serving manifest row');
  const manifest = ManifestSchema.parse(JSON.parse(decoder.decode(asBytes(manifestBytes.bytes))));
  const manifestAcquisitions = manifest.acquisitions;
  if (
    manifestAcquisitions.length !== acquisitionMeta.length ||
    manifestAcquisitions.some(
      (entry, index) =>
        entry.call_id !== acquisitionMeta[index]!.callId ||
        entry.endpoint !== acquisitionMeta[index]!.endpoint ||
        entry.data_as_of !== acquisitionMeta[index]!.dataAsOf ||
        entry.status !== acquisitionMeta[index]!.status ||
        entry.raw_sha256 !== acquisitionMeta[index]!.rawSha256,
    )
  ) {
    throw new ReplayIntegrityError('recorded acquisition metadata disagrees with the published manifest');
  }

  const graphRow = await db.execute({
    sql: `SELECT bytes FROM public_artifacts WHERE run_id = ? AND artifact_kind = 'graph'`,
    args: [original.runId],
  });
  const graphBytes = graphRow.rows[0];
  if (graphBytes === undefined) throw new ReplayIntegrityError('no serving graph row');
  const graph = JSON.parse(decoder.decode(asBytes(graphBytes.bytes))) as EvidenceGraph;
  if (graphHashOf(graph) !== original.graphHash) {
    throw new ReplayIntegrityError('stored graph bytes do not reproduce the publication graph hash');
  }

  return { graph, manifest, config, acquisitionMeta };
}

// ---------------------------------------------------------------------------
// Determinism reconstruction
// ---------------------------------------------------------------------------

/**
 * The recorded terminal failure: parsed from the graph's own deterministic
 * reasons (`hard failure <CODE>`, inside the graph hash) and cross-checked
 * against the run row.
 */
function recordedHardFailure(graph: EvidenceGraph, original: OriginalRun): GraphParts['hardFailure'] {
  const parsed = graph.sufficiency.deterministic_reasons
    .map((reason) => HARD_FAILURE_REASON.exec(reason))
    .find((match) => match !== null)?.[1];
  if (parsed !== undefined && !(TerminalFailure.options as readonly string[]).includes(parsed)) {
    throw new ReplayIntegrityError(`graph records an unknown terminal failure code ${parsed}`);
  }
  if ((parsed ?? null) !== original.terminalFailure) {
    throw new ReplayIntegrityError('recorded terminal failure disagrees with the graph');
  }
  return (parsed ?? null) as GraphParts['hardFailure'];
}

/** Whether the recorded freshness shows a failure the ACQUIRED_BASE gate reads. */
function failedBeforeClassification(freshness: ReadonlyArray<FreshnessAssessment>): boolean {
  return freshness.some(
    (assessment) =>
      ((assessment.field_group === 'market_24h' ||
        assessment.field_group === 'pool_trade' ||
        (assessment.field_group === 'candles' && assessment.requested_rows !== undefined)) &&
        !assessment.passed),
  );
}

interface ReconstructedMove {
  move: MoveClassification;
  candleRows: CandleRow[];
}

/**
 * Re-derives the move classification from the recorded candle bytes and the
 * recorded tick instant. The classifier reruns only where the original stage
 * machine ran it: a run that terminalized before MOVE_CLASSIFIED — by
 * §6 code or by an earlier freshness failure — carried the un-run state, and
 * the reconstruction must mirror that control flow, not the bytes alone.
 */
async function reconstructMove(
  db: DbClient,
  original: OriginalRun,
  bundle: RecordedBundle,
): Promise<ReconstructedMove> {
  const ohlcv = await db.execute({
    sql: `SELECT call_id, raw_sha256 FROM acquisitions
          WHERE run_id = ? AND raw_sha256 IS NOT NULL AND endpoint_template LIKE '%/ohlcv/%'
          ORDER BY rowid LIMIT 1`,
    args: [original.runId],
  });
  const ohlcvRow = ohlcv.rows[0];
  if (ohlcvRow === undefined) return { move: UNCLASSIFIED_MOVE, candleRows: [] };

  let ran: boolean;
  if (original.lifecycle === 'SUCCEEDED') {
    ran = true;
  } else if (PRE_CLASSIFICATION_CODES.includes(original.terminalFailure ?? '')) {
    ran = false;
  } else if (original.terminalFailure === 'STALE_DATA') {
    ran = !failedBeforeClassification(bundle.manifest.freshness);
  } else {
    // COVERAGE_INSUFFICIENT (the classifier's own verdict), RPC_UNVERIFIED
    // (VERIFIED runs after classification), INTERNAL_ERROR (pre-classification
    // internal breaks never reach an OHLCV acquisition).
    ran = true;
  }
  if (!ran) return { move: UNCLASSIFIED_MOVE, candleRows: [] };

  const rawBytes = asBytes(
    (await db.execute({ sql: 'SELECT bytes FROM artifacts WHERE sha256 = ?', args: [String(ohlcvRow.raw_sha256)] }))
      .rows[0]!.bytes,
  );
  const config = bundle.config;
  const stepMs = config.candle_coverage_policy.aggregate_minutes * 60_000;
  const rows: CandleRow[] = OhlcvWireSchema.parse(JSON.parse(decoder.decode(rawBytes))).data.attributes.ohlcv_list.map(
    ([ts, , , , close, volume]) => {
      const openTimeMs = wireTsToMs(ts);
      return {
        openTimeMs,
        closeTimeMs: openTimeMs + stepMs,
        close: close === null ? null : String(close),
        volume: volume === null ? '0' : String(volume),
        isEmpty: volume === 0,
      };
    },
  );
  const move = classifyMove(rows, config, new Date(original.scheduledAt), [String(ohlcvRow.call_id)]);
  return { move, candleRows: rows };
}

// ---------------------------------------------------------------------------
// Replay publication
// ---------------------------------------------------------------------------

/** Word counting exactly as the note renderer's §12.6 cap applies it. */
function wordCountOf(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/**
 * The §5 replay disclosure appended to the rendered note: original evidence
 * window, original run timestamp, replay instant, original run ID, banner.
 * Engine text, not registry prose — it carries no causal claim and passes
 * the same §12.6 validator before publication. Per the §12.6 ruling of
 * record (controller, fix round 1) it is rendered note body text and counts
 * toward the strict <170 cap — neither a citation nor manifest metadata.
 */
function replayDisclosureText(original: OriginalRun, graph: EvidenceGraph, replayAt: string): string {
  const windowText =
    graph.moveInterval !== null
      ? `evidence window ${graph.moveInterval.move_start} to ${graph.moveInterval.move_end}`
      : graph.tradeCoverage !== null
        ? `evidence window ${graph.tradeCoverage.requested_start} to ${graph.tradeCoverage.requested_end}`
        : `evidence instant ${original.scheduledAt}`;
  return `${REPLAY_BANNER} Run ${original.runId}: ${windowText}, recorded ${original.scheduledAt}, replayed ${replayAt}.`;
}

function appendReplayDisclosure(note: Note, disclosure: string, graph: EvidenceGraph): void {
  const report = validateNoteText(disclosure, graph);
  if (!report.ok) {
    throw new Error(
      `replay: disclosure failed the causal-language validator: ${report.violations.map((violation) => violation.code).join(', ')}`,
    );
  }
  note.facts = [...note.facts, disclosure];
}

/**
 * The deterministic fallback plan rendered against the reduced §12.6 budget:
 * prose + disclosure must stay strictly under 170 words combined, so the
 * planner's sentence set drops trailing sentences until the prose fits
 * `169 − disclosureWords` (the headline and the verdict line rendered as
 * `missing_or_unknown_text` always survive; dropping trailing sentences
 * never breaks per-sentence citation resolution).
 */
function fittedFallbackPlan(
  graph: EvidenceGraph,
  sufficiency: Sufficiency,
  disclosureWords: number,
): SentencePlan {
  const full = planFallbackSentencePlan(graph, sufficiency);
  const maxProseWords = MAX_NOTE_WORDS - 1 - disclosureWords;
  const textOf = (sentence: { sentence_id: string; fact_slot_ids: string[] }): string =>
    renderPlannedSentence(sentence.sentence_id as SentenceId, sentence.fact_slot_ids, { graph, sufficiency });
  const proseWordsOf = (sentences: Array<{ sentence_id: string; fact_slot_ids: string[] }>): number =>
    wordCountOf(sentences.map(textOf).join(' '));

  const sentences = full.sentences.map((sentence) => ({ ...sentence, fact_slot_ids: [...sentence.fact_slot_ids] }));
  let proseWords = proseWordsOf(sentences);
  while (proseWords > maxProseWords && sentences.length > 1) {
    sentences.pop();
    proseWords = proseWordsOf(sentences);
  }
  if (proseWords > maxProseWords) {
    throw new Error(
      `replay: fallback headline plus disclosure cannot fit the ${MAX_NOTE_WORDS}-word note cap`,
    );
  }
  return {
    version: SENTENCE_LIBRARY_VERSION,
    hypothesis_order: [...full.hypothesis_order],
    sentences,
    sentence_text_hash: canonicalHash(sentences.map(textOf)),
    validation: full.validation,
  };
}

interface ReplayPublication {
  verdict: Sufficiency['verdict'];
  publication: { publicationHash: string; runHash: string; noteHash: string; graphHash: string };
}

/**
 * The replay body: verify, reconstruct, compare hashes, publish the replay
 * bundle. Throws `ReplayIntegrityError` on any gate failure (nothing
 * published); other errors are invariant breaks and propagate.
 */
async function replayPublishedBundle(
  db: DbClient,
  clock: Clock,
  original: OriginalRun,
  replayRunId: string,
): Promise<ReplayPublication> {
  const bundle = await readRecordedBundle(db, original);
  const graph = bundle.graph;

  // The recorded classification: candle bytes + recorded tick instant, then
  // the interval must agree with the recorded graph.
  const { move, candleRows } = await reconstructMove(db, original, bundle);
  if (canonicalJson(move.interval ?? null) !== canonicalJson(graph.moveInterval ?? null)) {
    throw new ReplayIntegrityError('reconstructed move classification disagrees with the recorded interval');
  }

  // The recorded verdict document: re-derived sufficiency over the recorded
  // evidence set, hash-equal to the published sufficiency modulo the
  // self-referential graph hash.
  const hardFailure = recordedHardFailure(graph, original);
  const parts: GraphParts = {
    config: bundle.config,
    observations: graph.observations,
    events: graph.events,
    chainFacts: graph.chainFacts,
    missing: graph.missing,
    move,
    coverage: graph.tradeCoverage,
    freshness: bundle.manifest.freshness,
    liquidityPrior: null,
    hardFailure,
  };
  const reconstructed = computeSufficiency(parts, graph.hypotheses);
  const published = { ...graph.sufficiency, graph_hash: GRAPH_HASH_PLACEHOLDER };
  if (canonicalHash(reconstructed) !== canonicalHash(published)) {
    throw new ReplayIntegrityError('reconstructed sufficiency does not reproduce the published verdict document');
  }

  // The replay note: the deterministic fallback plan rendered against the
  // reduced §12.6 budget (prose + disclosure strictly under 170 words),
  // through the same validation and renderer as the run cycle, then the §5
  // disclosure. The engine never calls a narration model (§5).
  const replayAt = clock.now().toISOString();
  const disclosure = replayDisclosureText(original, graph, replayAt);
  const fallbackPlan = fittedFallbackPlan(graph, reconstructed, wordCountOf(disclosure));
  const selection: ModelSelection = {
    hypothesis_order: [...fallbackPlan.hypothesis_order],
    sentence_plan: fallbackPlan.sentences.map((sentence) => [sentence.sentence_id, [...sentence.fact_slot_ids]]),
  };
  const report = validateSelection(selection, graph, reconstructed);
  if (!report.ok) {
    throw new Error(
      `replay: deterministic plan failed validation: ${report.violations.map((violation) => violation.code).join(', ')}`,
    );
  }
  const note = renderNote({ ...fallbackPlan, validation: report }, graph, reconstructed);
  note.mode = 'REPLAY';
  appendReplayDisclosure(note, disclosure, graph);
  NoteSchema.parse(note);

  // The replay's own bundle: the reconstructed graph content-addressed, the
  // replay note, and the publication chained from the current publication of
  // record. The manifest records the original run's acquisition metadata and
  // identity (the evidence the replay consumed) under the replay run.
  const prior = await db.execute({
    sql: 'SELECT publication_hash FROM publications ORDER BY published_at DESC, publication_hash DESC LIMIT 1',
    args: [],
  });
  const previousPublicationHash = prior.rows[0] === undefined ? null : String(prior.rows[0].publication_hash);
  const candleCloses: PublishCandle[] = [];
  for (const row of candleRows) {
    if (row.close !== null) candleCloses.push({ closeTimeMs: row.closeTimeMs, close: row.close });
  }
  const candleAcquiredAt =
    bundle.manifest.freshness.find((assessment) => assessment.field_group === 'candles')?.acquisition_at ??
    original.scheduledAt;
  const publication = await publishRun(db, {
    runId: replayRunId,
    graph,
    note,
    validationReport: report,
    previousPublicationHash,
    clock,
    identity: bundle.manifest.identity_resolution,
    freshness: bundle.manifest.freshness,
    candleAcquiredAt,
    candleCloses,
    p95PoolTradeSeconds: bundle.config.freshness_limits.pool_trade.p95_seconds,
    acquisitionMeta: bundle.acquisitionMeta,
  });
  return { verdict: reconstructed.verdict, publication };
}

// ---------------------------------------------------------------------------
// Run-row lifecycle
// ---------------------------------------------------------------------------

async function createReplayRunRow(db: DbClient, original: OriginalRun, replayRunId: string, startedAt: string): Promise<void> {
  await db.execute({
    sql: `INSERT INTO runs (
            run_id, schedule_tick, scheduled_at, trigger_type, idempotency_key,
            target_config_hash, mode, profile, stage, lifecycle,
            stage_timestamps, started_at, replay_of_run_id, created_at, updated_at
          )
          VALUES (?, ?, ?, 'REPLAY', ?, ?, 'REPLAY', ?, 'TRIGGERED', 'RUNNING', ?, ?, ?, ?, ?)`,
    args: [
      replayRunId,
      `${original.scheduleTick}:replay`,
      original.scheduledAt,
      `replay:${original.runId}:${replayRunId}`,
      original.targetConfigHash,
      original.profile,
      canonicalJson({ TRIGGERED: startedAt }),
      startedAt,
      original.runId,
      startedAt,
      startedAt,
    ],
  });
}

/**
 * Terminalizes the replay run. Success writes the publication hashes, the
 * reconstructed verdict, `narration_status='FALLBACK'` and increments
 * `replay_count` in one batch — the scheduler's lease, active-run and
 * last-publication pointers stay untouched (a replay is not a current
 * publication, §5).
 */
async function terminalizeReplay(
  db: DbClient,
  replayRunId: string,
  at: string,
  outcome:
    | { ok: true; verdict: string; publication: ReplayPublication['publication'] }
    | { ok: false },
): Promise<void> {
  const statements = [
    {
      sql: `UPDATE runs SET stage = 'COMPLETED', lifecycle = ?, terminal_failure = ?,
                  sufficiency_verdict = ?, narration_status = 'FALLBACK',
                  graph_hash = ?, note_hash = ?, run_hash = ?, completed_at = ?, updated_at = ?
            WHERE run_id = ?`,
      args: outcome.ok
        ? [
            'SUCCEEDED',
            null,
            outcome.verdict,
            outcome.publication.graphHash,
            outcome.publication.noteHash,
            outcome.publication.runHash,
            at,
            at,
            replayRunId,
          ]
        : ['FAILED', 'INTERNAL_ERROR', 'NOT_EVALUATED', null, null, null, at, at, replayRunId],
    },
    ...(outcome.ok
      ? [
          {
            sql: 'UPDATE scheduler_state SET replay_count = replay_count + 1, updated_at = ? WHERE state_id = 1',
            args: [at],
          },
        ]
      : []),
  ];
  const result = await db.batch(statements, 'write');
  if (outcome.ok) {
    const counted = result[result.length - 1]?.rowsAffected ?? 0;
    if (Number(counted) !== 1) throw new Error('replayRun: scheduler_state row missing');
  }
}

/**
 * Replays a recorded run (§5 Replay semantics). See the module header for
 * the fail-closed gates and the zero-network contract.
 */
export async function replayRun(db: DbClient, input: ReplayRunInput): Promise<ReplayResult> {
  const original = await readOriginalRun(db, input.replayOfRunId);
  const replayRunId = randomUUID();
  const startedAt = input.clock.now().toISOString();
  await createReplayRunRow(db, original, replayRunId, startedAt);
  try {
    const result = await replayPublishedBundle(db, input.clock, original, replayRunId);
    await terminalizeReplay(db, replayRunId, input.clock.now().toISOString(), {
      ok: true,
      verdict: result.verdict,
      publication: result.publication,
    });
    return { replayRunId, graphHashMatch: true, sufficiencyHashMatch: true };
  } catch (error) {
    await terminalizeReplay(db, replayRunId, input.clock.now().toISOString(), { ok: false });
    if (error instanceof ReplayIntegrityError) {
      return { replayRunId, graphHashMatch: false, sufficiencyHashMatch: false };
    }
    throw error;
  }
}

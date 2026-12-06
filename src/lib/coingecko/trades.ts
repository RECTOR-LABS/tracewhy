/**
 * Trade-window fetch (Task 25, SPEC-BE §8/§13).
 *
 * - `fetchTradesWindow` walks the `/trades/range` cursor over
 *   `moveStart−300s → moveEnd+300s` (§8; quiet ticks pass their own 30-minute
 *   window) with a hard cap of two pages × 300 rows — a third page request is
 *   never issued. `from`/`to` travel as unix seconds; `include_anomalous=true`
 *   and `per_page=300` come pinned from the registry path.
 * - Every page call is recorded through `recordAcquisition` (FR-03), failures
 *   included; an `INVALID_SCHEMA` page is recorded and then re-raised so
 *   coverage can never silently stand on a broken page.
 * - The §13 run budget (≤18 recorded calls per run, failed calls included) is
 *   enforced here against the persisted rows: a page request that would make
 *   call 19 is never issued. Blocked before any real page response, the walk
 *   throws `TradesBudgetExhaustedError` — a non-request is never dressed up as
 *   an empty response (`NO_TRADES_OBSERVED`); mid-walk it stops, and the
 *   un-walked non-null cursor surfaces as truncation downstream.
 *   `countRunAcquisitions` is the reusable counting seam for the same budget
 *   at the run-cycle wiring.
 */

import type { DbClient } from '../db/client';
import type { Acquisition } from '../entities';
import type { CgClient } from './client';
import {
  AcquisitionError,
  MAX_RUN_ACQUISITIONS,
  TRADES_RESPONSE_SCHEMA,
  fetchAcquisition,
  type CgFetch,
  type TradesResponse,
} from './endpoints';
import { countRunAcquisitions, recordAcquisition } from './persist';

export interface TradeRow {
  txHash: string;
  blockTimestampMs: number;
  kind: string;
  volumeInUsd: string;
  isAnomalous: boolean;
}

export interface TradePage {
  rows: TradeRow[];
  nextCursor: string | null;
}

export interface TradesWindowInput {
  runId: string;
  pool: string;
  startMs: number;
  endMs: number;
  /**
   * Calls this pipeline attempt may still spend on trades. When set, the walk
   * counts against this attempt-scoped budget instead of the durable
   * `acquisitions` rows — a resumed run re-executes its stages and must not
   * inherit a killed attempt's rows against the §13 cap. Absent (Task 30
   * callers): the durable per-run count gates, as before.
   */
  budgetRemaining?: number;
}

export interface TradesWindowResult {
  pages: TradePage[];
  acquisitions: Acquisition[];
}

const MAX_TRADE_PAGES = 2;

/**
 * The run budget was exhausted before any real page response existed. Thrown
 * instead of returning empty pages: an empty pages list means "empty
 * response" (§8 `NO_TRADES_OBSERVED`) downstream, and a non-request is not an
 * empty response — it must never read as a quiet window.
 */
export class TradesBudgetExhaustedError extends Error {
  constructor(runId: string) {
    super(`run acquisition budget exhausted before the first trades page request for ${runId}`);
    this.name = 'TradesBudgetExhaustedError';
  }
}

function toTradeRow(row: TradesResponse['data'][number]): TradeRow {
  const attributes = row.attributes;
  return {
    txHash: attributes.tx_hash,
    blockTimestampMs: Date.parse(attributes.block_timestamp),
    kind: attributes.kind,
    volumeInUsd: attributes.volume_in_usd,
    isAnomalous: attributes.is_anomalous,
  };
}

function toTradePage(parsed: TradesResponse): TradePage {
  return { rows: parsed.data.map(toTradeRow), nextCursor: parsed.meta?.next_cursor ?? null };
}

export async function fetchTradesWindow(
  client: CgClient,
  db: DbClient,
  input: TradesWindowInput,
): Promise<TradesWindowResult> {
  const pages: TradePage[] = [];
  const acquisitions: Acquisition[] = [];
  let cursor: string | undefined;

  for (;;) {
    // Attempt-scoped budget when supplied (resumed-run semantics); otherwise
    // the durable per-run count gates, as before.
    const budgetLeft =
      input.budgetRemaining !== undefined
        ? input.budgetRemaining
        : MAX_RUN_ACQUISITIONS - (await countRunAcquisitions(db, input.runId));
    if (budgetLeft <= 0) {
      // No real page response yet: a non-request must not masquerade as an
      // empty response, so fail closed. Mid-walk, the pages already carry a
      // real response and the un-walked non-null cursor reads TRUNCATED
      // downstream — stopping there stays a break.
      if (pages.length === 0) throw new TradesBudgetExhaustedError(input.runId);
      break;
    }
    if (input.budgetRemaining !== undefined) input.budgetRemaining -= 1;

    const callParams: Record<string, string | number> = {
      pool: input.pool,
      from: Math.floor(input.startMs / 1000),
      to: Math.floor(input.endMs / 1000),
    };
    if (cursor !== undefined) callParams.cursor = cursor;

    let fetched: CgFetch;
    try {
      fetched = await fetchAcquisition(client, 'poolTrades', callParams);
    } catch (error) {
      if (error instanceof AcquisitionError) {
        const acquisition = { ...error.acquisition, run_id: input.runId };
        await recordAcquisition(db, { runId: input.runId, acquisition, rawBytes: error.rawBytes });
        acquisitions.push(acquisition);
      }
      throw error;
    }

    const acquisition = { ...fetched.acquisition, run_id: input.runId };
    if (fetched.body === null) {
      await recordAcquisition(db, { runId: input.runId, acquisition });
      acquisitions.push(acquisition);
      break;
    }

    await recordAcquisition(db, { runId: input.runId, acquisition, rawBytes: fetched.body.bytes });
    acquisitions.push(acquisition);

    const page = toTradePage(TRADES_RESPONSE_SCHEMA.parse(fetched.body.parsed));
    pages.push(page);

    if (page.nextCursor === null || pages.length >= MAX_TRADE_PAGES) break;
    cursor = page.nextCursor;
  }

  return { pages, acquisitions };
}

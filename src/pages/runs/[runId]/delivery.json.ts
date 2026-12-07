/**
 * `GET /runs/{run_id}/delivery.json` — the mutable `delivery` projection
 * row's bytes (SPEC-BE §17/§22). Mutable by design: rewritten as delivery
 * transitions happen and excluded from `run_hash` and the publication hash
 * chain, so it is served under `Cache-Control: no-store`. Runs with no push
 * trigger (quiet ticks, replay runs) get the deterministic `NOT_SENT`
 * projection synthesized by the loader. Unknown runs 404 as JSON.
 */

import type { APIRoute } from 'astro';

import {
  artifactResponse,
  CACHE_DELIVERY,
  loadRunBundle,
  notFoundResponse,
  servingDb,
} from '../../../lib/public/load';

export const GET: APIRoute = async ({ params }) => {
  const runId = params.runId;
  if (runId === undefined) return notFoundResponse();
  const bundle = await loadRunBundle(await servingDb(), runId);
  if (bundle === null) return notFoundResponse();
  return artifactResponse(bundle.delivery, CACHE_DELIVERY);
};

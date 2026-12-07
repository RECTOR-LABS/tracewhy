/**
 * `GET /runs/{run_id}/graph.json` — the canonical evidence graph's exact
 * stored bytes (SPEC-BE §17). Content-addressed artifact: served under the
 * `immutable` cache class; unknown runs 404 as JSON under `no-store`.
 */

import type { APIRoute } from 'astro';

import {
  artifactResponse,
  CACHE_IMMUTABLE,
  loadRunBundle,
  notFoundResponse,
  servingDb,
} from '../../../lib/public/load';

export const GET: APIRoute = async ({ params }) => {
  const runId = params.runId;
  if (runId === undefined) return notFoundResponse();
  const bundle = await loadRunBundle(await servingDb(), runId);
  if (bundle === null) return notFoundResponse();
  return artifactResponse(bundle.graph, CACHE_IMMUTABLE);
};

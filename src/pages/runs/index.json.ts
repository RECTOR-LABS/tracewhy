/**
 * `GET /runs/index.json` — the last 50 runs newest-first with the delivery
 * projection (SPEC-BE §17). Changing on every tick: served under
 * `Cache-Control: no-cache` with an ETag over the payload so conditional
 * requests revalidate instead of freezing a stale index. The body is
 * canonical JSON — the ETag is stable for identical content.
 */

import type { APIRoute } from 'astro';

import { canonicalJson, rawHash } from '../../lib/canonical';
import { artifactResponse, CACHE_INDEX, loadRunsIndex, servingDb } from '../../lib/public/load';

function matchesEtag(ifNoneMatch: string | null, etag: string): boolean {
  if (ifNoneMatch === null) return false;
  return ifNoneMatch
    .split(',')
    .map((candidate) => candidate.trim().replace(/^W\//, ''))
    .includes(etag);
}

export const GET: APIRoute = async ({ request }) => {
  const entries = await loadRunsIndex(await servingDb());
  const body = new TextEncoder().encode(canonicalJson({ runs: entries }));
  const etag = `"${rawHash(body)}"`;
  if (matchesEtag(request.headers.get('if-none-match'), etag)) {
    return new Response(null, {
      status: 304,
      headers: new Headers({ etag, 'cache-control': CACHE_INDEX }),
    });
  }
  return artifactResponse(body, CACHE_INDEX, etag);
};

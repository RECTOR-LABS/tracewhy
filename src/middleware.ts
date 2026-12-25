import { defineMiddleware } from 'astro:middleware';

/**
 * CSP register matrix (SPEC-FE §3, as amended at G0).
 *
 * With `output: 'server'`, Astro delivers its `security.csp` policy as a
 * response header on rendered routes: the five configured directives plus its
 * generated `script-src`/`style-src` hash segments. The middleware assigns
 * each response its register:
 *
 * - island register (`/`, `/runs`): keep Astro's hash-pinned `script-src`
 *   (the island-runtime bootstrap is the only inline script anywhere) and
 *   replace the generated hash-bearing `style-src` segment with
 *   `style-src 'self' 'unsafe-inline'` so Radix popper/RemoveScroll inline
 *   style attributes stay legal and exactly one `style-src` remains;
 * - permalink register and non-rendered routes (`/runs/{id}` HTML, every
 *   `.json` artifact route, `/api/*`, unmatched paths rendered through the
 *   404 route): the full strict policy, replacing Astro's header wholesale.
 */
const BLOB_MEDIA_SRC = "media-src 'self' https://aao9jkiaxyqpjdby.public.blob.vercel-storage.com";

const STRICT_CSP =
  `default-src 'none'; img-src 'self'; ${BLOB_MEDIA_SRC}; font-src 'self'; style-src 'self'; script-src 'self'; connect-src 'none'; frame-ancestors 'none'`;

// Used only when no Astro-generated header exists on an island route (no
// rendered page to hash): script-src 'self' covers bundled hydration chunks.
const ISLAND_FALLBACK_CSP =
  `default-src 'none'; img-src 'self'; ${BLOB_MEDIA_SRC}; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'none'; frame-ancestors 'none'`;

function islandRegister(pathname: string): boolean {
  const normalized = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  return normalized === '/' || normalized === '/runs';
}

function islandCsp(response: { headers: { get(name: string): string | null } }): string {
  const generated = response.headers.get('content-security-policy');
  if (generated === null) {
    return ISLAND_FALLBACK_CSP;
  }
  return generated
    .split(';')
    .map((directive) => directive.trim())
    .filter(Boolean)
    .map((directive) =>
      directive.startsWith('style-src') ? "style-src 'self' 'unsafe-inline'" : directive,
    )
    .join('; ');
}

export const onRequest = defineMiddleware(async (context, next) => {
  // Parked gate (2026-12-25): every /api/* route returns 410 before any
  // handler, provider, DB, or KV work runs. `API_PARKED=0` disables it
  // (e.g. the HTTP test harness); unset or any other value keeps it on.
  if (
    (context.url.pathname === '/api' || context.url.pathname.startsWith('/api/')) &&
    process.env.API_PARKED !== '0'
  ) {
    return new Response(JSON.stringify({ status: 'parked', reason: 'project parked — hackathon wind-down 2026-12-25' }), {
      status: 410,
      headers: new Headers({
        'content-type': 'application/json',
        'content-security-policy': STRICT_CSP,
      }),
    });
  }
  try {
    const response = await next();
    const csp = islandRegister(context.url.pathname) ? islandCsp(response) : STRICT_CSP;
    response.headers.set('content-security-policy', csp);
    return response;
  } catch (error) {
    // A thrown render must not bypass register assignment (T41 review
    // carry): the 500 carries the register header too. Island routes have
    // no rendered page to hash on this path, so the fallback policy applies.
    console.error('tracewhy render failed:', error);
    const csp = islandRegister(context.url.pathname) ? ISLAND_FALLBACK_CSP : STRICT_CSP;
    return new Response('Internal Server Error', {
      status: 500,
      headers: new Headers({
        'content-type': 'text/plain; charset=utf-8',
        'content-security-policy': csp,
      }),
    });
  }
});

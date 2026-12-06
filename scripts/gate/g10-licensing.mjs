// G10 — licensing and publication policy gate (SPEC-BE gate table; plan Task 8).
// This is a live Day-1 gate step: it makes read-only HTTP GETs against the
// CoinGecko Terms of Use, the CoinGecko Attribution Guide (brand.coingecko.com
// brand guidelines), the GeckoTerminal disclaimer, and — informationally — the
// RPC candidate providers' terms pages. No credentials, no query-string parameters, no
// cookies; the fetch set is the fixed URL list below (the runtime-forbidden
// "arbitrary URL fetches" rule governs the product runtime, which never
// fetches any of these pages).
// Run from the repository root:
//   node scripts/gate/g10-licensing.mjs
// Exit 0 when the repository policy written to scripts/gate/policy.json
// matches the G0-ratified decision 7 defaults exactly and every required
// terms/attribution page answers HTTP 200; exit 1 otherwise, printing the
// SPEC-BE G10 fail action ("withhold raw licensed bodies; publish hashes/
// metadata/excerpts as permitted") before exiting.
// Evidence records the policy decisions and their terms basis: per fetched
// page only the status, byte count, SHA-256 over exact received bytes and a
// bounded ≤ MAX_EXCERPT_CHARS-character text excerpt — the same excerpt
// discipline the policy mandates for every public artifact. Raw page bodies
// are never written anywhere by this gate.
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { KEY_LIKE_PATTERN, sha256Hex, writeEvidence } from './lib.mjs';

const POLICY_FILE = 'scripts/gate/policy.json';
const FETCH_TIMEOUT_MS = 15_000;
const USER_AGENT = 'tracewhy-g10-gate/1.0 (read-only terms check)';

// The policy of record (G0 open decision 7, ratified 2026-12-04T18:27:28Z;
// FR-24 attribution strings; SPEC-BE §15 hash/excerpt discipline, §19
// retention). Written verbatim to scripts/gate/policy.json; Task 33 copies it
// into src/lib/notes/policy.json and Task 37's publisher imports it.
const POLICY = {
  schema: 'tracewhy.policy/v1',
  basis: 'G0 open decision 7 (ratified 2026-12-04T18:27:28Z); FR-24; SPEC-BE §15/§19',
  MAX_EXCERPT_CHARS: 200,
  ATTRIBUTION_CG: 'Data powered by CoinGecko API',
  ATTRIBUTION_GT: 'On-chain data provided by GeckoTerminal',
  RAW_BODY_STORAGE: {
    private_only: true,
    retention_min_days_after_judging: 90,
    public_artifacts_carry: [
      'hashes',
      'call_metadata',
      'excerpts_within_max_excerpt_chars',
      'source_links',
    ],
  },
  BRAND_ASSETS: {
    official_unmodified_only: true,
    assets_directory: 'public/brand/third-party/',
    no_endorsement_implication: true,
  },
};

// Required basis pages: CoinGecko terms + attribution (the G10 criterion's
// "CoinGecko terms and brand rules") and the GeckoTerminal disclaimer (the
// terms basis for the onchain pool/token data behind ATTRIBUTION_GT). Each
// page carries one low-brittleness content probe asserting it is the page the
// policy names — a probe miss fails the gate with a clear reason.
const REQUIRED_PAGE_URLS = {
  coingecko_terms_of_use: {
    url: 'https://www.coingecko.com/en/terms',
    probe: { label: 'mentions_licensing_language', pattern: /\blicen[sc]e/i },
  },
  coingecko_attribution_guide: {
    url: 'https://brand.coingecko.com/resources/attribution-guide',
    probe: { label: 'mentions_powered_by_attribution', pattern: /\bpowered by\b|\bdata (?:provided|powered) by\b/i },
  },
  geckoterminal_disclaimer: {
    url: 'https://www.geckoterminal.com/disclaimer',
    probe: { label: 'mentions_disclaimer_language', pattern: /\bdisclaimer\b|\bliability\b/i },
  },
};

// Informational only: the RPC provider pair is selected at Task 11
// (RECTOR-gated) from the plan's candidate list. Candidate terms pages are
// recorded so the picked pair inherits a verified basis; a non-200 candidate
// here does not fail G10.
const RPC_CANDIDATE_TERMS_URLS = {
  helius: 'https://www.helius.dev/terms',
  quicknode: 'https://www.quicknode.com/terms',
  ankr: 'https://www.ankr.com/terms/',
  drpc: 'https://drpc.net/terms',
};

// HTML → bounded plain-text excerpt: script/style bodies stripped, entities
// decoded, whitespace collapsed, sliced to MAX_EXCERPT_CHARS from the first
// attribution/licensing-relevant marker (word-bounded so markup junk such as
// "Brandmark" asset names cannot match) so the excerpt carries the terms
// basis rather than page chrome.
function readableExcerpt(bytes) {
  const text = bytes
    .toString('utf8')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();
  const marker = /\b(?:attribution|brand|licen[sc]\w*|powered)\b/i.exec(text);
  const start = marker ? Math.max(0, marker.index - 20) : 0;
  const excerpt = text.slice(start, start + POLICY.MAX_EXCERPT_CHARS);
  return { excerpt, truncated: start + excerpt.length < text.length, text };
}

async function fetchPage(url, probe = null) {
  try {
    const response = await fetch(url, {
      headers: { 'user-agent': USER_AGENT, accept: 'text/html' },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    const result = {
      url,
      final_url: response.url,
      status: response.status,
      byte_count: bytes.length,
      sha256: sha256Hex(bytes),
      content_type: response.headers.get('content-type'),
      excerpt: null,
      excerpt_truncated: false,
      excerpt_withheld: null,
    };
    if (response.status === 200) {
      const { excerpt, truncated, text } = readableExcerpt(bytes);
      // Evidence discipline: never record a string the repository's own
      // key-like scanner would refuse — withhold the excerpt instead.
      if (KEY_LIKE_PATTERN.test(excerpt)) {
        result.excerpt_withheld = 'matched repository key-like pattern';
      } else {
        result.excerpt = excerpt;
        result.excerpt_truncated = truncated;
      }
      if (probe) {
        result.probe = probe.label;
        result.probe_found = probe.pattern.test(text);
      }
    }
    return result;
  } catch (error) {
    return {
      url,
      status: null,
      error_class: error?.cause?.code ?? error?.name ?? 'unknown_error',
      excerpt: null,
      excerpt_truncated: false,
      excerpt_withheld: null,
    };
  }
}

function policyAssertions(policy) {
  const storage = policy.RAW_BODY_STORAGE ?? {};
  const brand = policy.BRAND_ASSETS ?? {};
  const requiredCarries = [
    'hashes',
    'call_metadata',
    'excerpts_within_max_excerpt_chars',
    'source_links',
  ];
  return {
    max_excerpt_chars_is_ratified_200: policy.MAX_EXCERPT_CHARS === 200,
    attribution_cg_string_matches_fr24:
      policy.ATTRIBUTION_CG === 'Data powered by CoinGecko API',
    attribution_gt_string_matches_fr24:
      policy.ATTRIBUTION_GT === 'On-chain data provided by GeckoTerminal',
    raw_body_storage_private_only: storage.private_only === true,
    raw_body_retention_at_least_judging_plus_90_days:
      storage.retention_min_days_after_judging >= 90,
    public_artifacts_carry_hashes_metadata_excerpts_source_links:
      Array.isArray(storage.public_artifacts_carry) &&
      requiredCarries.every((item) => storage.public_artifacts_carry.includes(item)),
    brand_assets_official_unmodified_only: brand.official_unmodified_only === true,
    no_endorsement_implication: brand.no_endorsement_implication === true,
  };
}

writeFileSync(POLICY_FILE, `${JSON.stringify(POLICY, null, 2)}\n`, 'utf8');

const assertions = policyAssertions(POLICY);

const requiredPages = {};
for (const [name, { url, probe }] of Object.entries(REQUIRED_PAGE_URLS)) {
  requiredPages[name] = await fetchPage(url, probe);
}

const candidatePages = {};
for (const [name, url] of Object.entries(RPC_CANDIDATE_TERMS_URLS)) {
  candidatePages[name] = await fetchPage(url);
}

const recordedExcerpts = [...Object.values(requiredPages), ...Object.values(candidatePages)]
  .map((page) => page.excerpt)
  .filter((excerpt) => typeof excerpt === 'string');
const excerptsWithinCap = recordedExcerpts.every(
  (excerpt) => excerpt.length <= POLICY.MAX_EXCERPT_CHARS,
);
assertions.required_terms_pages_all_200 = Object.values(requiredPages).every(
  (page) => page.status === 200,
);
assertions.required_terms_content_probes_found = Object.values(requiredPages).every(
  (page) => page.probe_found !== false,
);
assertions.recorded_excerpts_within_cap = excerptsWithinCap;

const evidence = {
  gate: 'G10',
  name: 'licensing-publication-policy',
  checked_at: new Date().toISOString(),
  ratified_basis: {
    decision: 'G0 open decision 7 — raw licensed-data retention + public excerpt policy',
    record: 'evidence/day-1/g0-design-approval.md',
    decision_instant: '2026-12-04T18:27:28Z',
    defaults: {
      raw_bodies_private: true,
      retention: 'judging end + at least 90 days',
      public_surface: 'hashes/metadata/short excerpts ≤ 200 chars/source links',
      max_excerpt_chars: 200,
    },
  },
  policy_file: POLICY_FILE,
  policy_assertions: assertions,
  required_terms_pages: requiredPages,
  rpc_candidate_terms: {
    note: 'Informational only: the provider pair is selected at Task 11 (RECTOR-gated). Candidate terms pages are recorded so the picked pair inherits a verified basis; a non-200 candidate here does not fail G10.',
    pages: candidatePages,
  },
  jupiter_terms: {
    fetched: false,
    reason:
      'No Jupiter exchange API is in the runtime data path — market data comes from the CoinGecko Pro API and pool/token data from GeckoTerminal; ADR-5 names Jupiter the target token, not a data provider.',
  },
  excerpt_discipline: {
    max_excerpt_chars: POLICY.MAX_EXCERPT_CHARS,
    excerpts_within_cap: excerptsWithinCap,
  },
  fixture_rule:
    'Fixtures derived from licensed raw bodies stay in the private repository; the public surface receives only hashes/metadata/excerpts ≤ 200 chars/source links (decision 7).',
  brand_assets: {
    rule: 'official unmodified brand assets only, never implying partnership or endorsement (FR-24)',
    assets_directory: POLICY.BRAND_ASSETS.assets_directory,
    assets_directory_exists_at_gate_time: existsSync(
      path.resolve(POLICY.BRAND_ASSETS.assets_directory),
    ),
  },
  rpc_attribution_rule:
    'Independent Solana RPC evidence is labeled separately with provider and context_slot and never attributed to CoinGecko (FR-24).',
  on_fail_action:
    'Withhold raw licensed bodies; publish hashes/metadata/excerpts as permitted (SPEC-BE G10).',
  raw_page_bodies_stored: false,
};

writeEvidence('g10-licensing', evidence);

const failed = Object.entries(assertions)
  .filter(([, ok]) => !ok)
  .map(([name]) => name);

if (failed.length > 0) {
  console.log(`g10: FAIL — failed assertions: ${failed.join(', ')}`);
  for (const [name, page] of Object.entries(requiredPages)) {
    if (page.status !== 200) console.log(`g10: required page not 200 — ${name}: ${page.url}`);
    else if (page.probe_found === false) console.log(`g10: required page failed content probe — ${name} (${page.probe}): ${page.url}`);
  }
  console.log(
    'g10: fail action per SPEC-BE G10 — withhold raw licensed bodies; publish hashes/metadata/excerpts as permitted.',
  );
  process.exit(1);
}

const describeCandidate = (name, page) => `${name}:${page.status ?? `unreachable (${page.error_class})`}`;
console.log(`g10: policy written to ${POLICY_FILE} — ${Object.keys(assertions).length} assertions hold`);
console.log(
  `g10: required terms pages 200 OK — ${Object.keys(requiredPages).join(', ')}`,
);
console.log(
  `g10: rpc candidate terms recorded (informational; Task 11 selects the pair) — ${Object.entries(candidatePages)
    .map(([name, page]) => describeCandidate(name, page))
    .join(' ')}`,
);
console.log(
  'g10: licensing/publication policy gate PASS — raw bodies stay private; public surface carries hashes/metadata/excerpts ≤ 200 chars/source links; official unmodified brand assets only; no endorsement implication.',
);

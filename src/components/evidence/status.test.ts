/* Component tests for the evidence status surface (Task 49). Every §5 row
 * renders its label + icon, every enum token renders with its §12 phrase,
 * the StatusPanel ends the scroll, banners carry the §6 roles/labels, the
 * timeline strip terminates on failure, and delivery rows render the exact
 * human labels. Rendered through the Astro container API (zero-JS register). */
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { describe, expect, it } from 'vitest';

import Banner from './Banner.astro';
import DeliveryRow from './DeliveryRow.astro';
import RunTimelineStrip from './RunTimelineStrip.astro';
import StatusPanel from './StatusPanel.astro';
import VerdictStripAstro from './VerdictStrip.astro';
import {
  READER_LABELS,
  STAGE_LABELS,
  STATUS_PHRASES,
  TERMINAL_FAILURES,
  outcomeSentence,
  readerLabel,
  sourceLabel,
  statusClass,
  type OutcomeInput,
} from './status';
import {
  CoverageState,
  HypothesisType,
  MissingDataCode,
  ObservationClass,
  RunStage,
  SufficiencyVerdict,
  TimeRelation,
} from '../../lib/entities';

/** Container + render helper (created once per suite run). */
const container = await AstroContainer.create();

/** Renders a component to HTML with the given props. */
async function render(component: unknown, props: Record<string, unknown>): Promise<string> {
  return container.renderToString(component as never, { props });
}

describe('statusClass — §5 matrix as data', () => {
  it('every kind pairs a chip, an icon (inline SVG, no emoji) and a text label', () => {
    for (const kind of ['success', 'info', 'warning', 'error', 'neutral', 'replay'] as const) {
      const s = statusClass(kind);
      expect(s.chip).toMatch(/bg-/);
      expect(s.chip).toMatch(/text-/);
      expect(s.icon).toContain('<svg');
      expect(s.label.length).toBeGreaterThan(0);
    }
  });

  it('violet (replay) is distinct from every other kind and uses the replay token', () => {
    const replay = statusClass('replay');
    expect(replay.chip).toContain('replay');
    expect(replay.chip).toContain('text-replay');
    for (const kind of ['success', 'info', 'warning', 'error', 'neutral'] as const) {
      expect(statusClass(kind).chip).not.toContain('replay');
    }
  });
});

describe('STATUS_PHRASES — §12 human-phrase table', () => {
  it('carries the exact phrase for every enum token in the table', () => {
    const expected: Array<[string, string]> = [
      ['RPC_UNVERIFIED', 'independent onchain verification unavailable'],
      ['STALE_DATA', 'required data exceeded its freshness limit'],
      ['COVERAGE_INSUFFICIENT', 'candle coverage was incomplete'],
      ['THIN_LIQUIDITY', 'pool liquidity is below the configured floor'],
      ['IDENTITY_MISMATCH', 'provider identity disagreed with the pre-registered target'],
      ['POOL_UNSUPPORTED', 'the pre-registered pool was not offered by the provider'],
      ['DEPENDENCY_UNAVAILABLE', 'market data provider unavailable'],
      ['INTERNAL_ERROR', 'an internal error occurred'],
      ['INSUFFICIENT_EVIDENCE', 'required evidence fields were missing or inconsistent'],
      ['NO_CONFIGURED_MOVE', 'no configured move was found in closed 15-minute candles'],
      ['CAUSE_UNKNOWN', 'the evidence does not support a defensible single cause'],
    ];
    expect(Object.keys(STATUS_PHRASES)).toHaveLength(expected.length);
    for (const [token, phrase] of expected) {
      expect(STATUS_PHRASES[token]).toBe(phrase);
    }
  });

  it('TERMINAL_FAILURES matches the SPEC-BE §6 eight codes (INSUFFICIENT_EVIDENCE excluded)', () => {
    expect(TERMINAL_FAILURES).toHaveLength(8);
    expect(TERMINAL_FAILURES).not.toContain('INSUFFICIENT_EVIDENCE');
  });
});

/** Strips tags: the visible text layer (attributes like title= vanish with them). */
function visible(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('StatusPanel — operational panel ends the scroll', () => {
  it('every TerminalFailure renders the plain phrase first with the enum only in the title', async () => {
    for (const token of TERMINAL_FAILURES) {
      const html = await render(StatusPanel, {
        terminalFailure: token,
        meaning: 'The run stopped before publication.',
      });
      expect(html).toContain(`data-terminal-failure="${token}"`);
      expect(html).not.toContain('data-testid="panel-phrase"');
      expect(html).not.toContain('data-testid="panel-token"');
      expect(html).toContain(`title="${token} — ${STATUS_PHRASES[token]}"`);
      const text = visible(html);
      expect(text).toContain(STATUS_PHRASES[token]);
      expect(text).not.toContain(token);
      // Plain phrase leads; the meaning sentence follows.
      expect(text.indexOf(STATUS_PHRASES[token] ?? '')).toBeLessThan(
        text.indexOf('The run stopped before publication.'),
      );
      expect(html).toContain('No evidence-based explanatory note exists for this run');
    }
  });

  it('DEPENDENCY_UNAVAILABLE renders the token with no note-shaped prose beyond the status sentence', async () => {
    const html = await render(StatusPanel, {
      terminalFailure: 'DEPENDENCY_UNAVAILABLE',
      meaning: 'The market data provider was unavailable; the run could not acquire evidence.',
    });
    // The only sentence-shaped prose is the meaning + the no-note status sentence.
    const prose = html
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    expect(prose).toContain(STATUS_PHRASES.DEPENDENCY_UNAVAILABLE);
    expect(prose).not.toMatch(/because of the (move|drop|price)/i);
    expect(prose).not.toMatch(/caused by/i);
    expect(prose).not.toMatch(/likely due to/i);
    expect(html).not.toMatch(/hypothesis/i);
    expect(html).not.toMatch(/data-testid="note-body"/);
  });

  it('expected vs observed values render when provided', async () => {
    const html = await render(StatusPanel, {
      terminalFailure: 'IDENTITY_MISMATCH',
      meaning: 'Provider identity disagreed with the pre-registered target.',
      expected: 'mint EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      observed: 'mint So11111111111111111111111111111111111111112',
    });
    expect(html).toContain('data-testid="panel-expected"');
    expect(html).toContain('data-testid="panel-observed"');
    expect(html).toContain('So11111111111111111111111111111111111111112');
  });
});

describe('VerdictStrip — plain labels first, enum tokens demoted to titles', () => {
  it('all 8 TerminalFailure strips render the plain label + phrase with the enum only in the title', async () => {
    for (const token of TERMINAL_FAILURES) {
      const html = await render(VerdictStripAstro, {
        verdict: 'NOT_EVALUATED',
        terminalFailure: token,
        asOf: '2026-12-08T12:00:00Z',
      });
      expect(html).toContain('data-testid="strip-label"');
      expect(html).toContain('Operational failure');
      expect(html).toContain('<svg');
      expect(visible(html)).toContain(STATUS_PHRASES[token]);
      expect(visible(html)).not.toContain(token);
      expect(html).toContain(`title="${token} — ${STATUS_PHRASES[token]}"`);
    }
  });

  it('quiet tick renders the plain quiet label with the enum only in the title', async () => {
    const html = await render(VerdictStripAstro, {
      verdict: 'CONTEXT_SUFFICIENT',
      causeStatus: 'NO_CONFIGURED_MOVE',
      asOf: '2026-12-08T12:00:00Z',
    });
    expect(html).toContain('data-testid="strip-label"');
    expect(html).toContain('Quiet tick');
    expect(visible(html)).toContain(STATUS_PHRASES.NO_CONFIGURED_MOVE);
    expect(visible(html)).not.toContain('NO_CONFIGURED_MOVE');
    expect(html).toContain(`title="NO_CONFIGURED_MOVE — ${STATUS_PHRASES.NO_CONFIGURED_MOVE}"`);
  });

  it('INSUFFICIENT_EVIDENCE renders the warning label with the enum only in the title', async () => {
    const html = await render(VerdictStripAstro, {
      verdict: 'INSUFFICIENT_EVIDENCE',
      asOf: '2026-12-08T12:00:00Z',
    });
    expect(html).toContain('Insufficient evidence');
    expect(visible(html)).toContain(STATUS_PHRASES.INSUFFICIENT_EVIDENCE);
    expect(visible(html)).not.toContain('INSUFFICIENT_EVIDENCE');
    expect(html).toContain(`title="INSUFFICIENT_EVIDENCE — ${STATUS_PHRASES.INSUFFICIENT_EVIDENCE}"`);
  });

  it('CONTEXT_SUFFICIENT + CAUSE_UNKNOWN renders success + the plain cause-unknown chip', async () => {
    const html = await render(VerdictStripAstro, {
      verdict: 'CONTEXT_SUFFICIENT',
      causeStatus: 'CAUSE_UNKNOWN',
      asOf: '2026-12-08T12:00:00Z',
    });
    expect(html).toContain('Context sufficient');
    expect(html).toContain('Cause unknown');
    expect(html).toContain('title="CAUSE_UNKNOWN — the evidence does not support a defensible single cause"');
    expect(visible(html)).not.toContain('CAUSE_UNKNOWN');
  });

  it('missing news renders the disclosed chip', async () => {
    const html = await render(VerdictStripAstro, {
      verdict: 'CONTEXT_SUFFICIENT',
      sourcesMissing: true,
      asOf: '2026-12-08T12:00:00Z',
    });
    expect(html).toContain('Context sufficient');
    expect(html).toContain('sources missing (disclosed)');
  });

  it('NOT_EVALUATED with no terminalFailure carries no success encoding and keeps the token out of the text layer', async () => {
    const html = await render(VerdictStripAstro, {
      verdict: 'NOT_EVALUATED',
      asOf: '2026-12-08T12:00:00Z',
    });
    expect(html).toContain('Operational failure');
    expect(html).toContain('<svg');
    expect(html).not.toContain('Context sufficient');
    expect(html).toContain('data-status-kind="error"');
    expect(visible(html)).not.toContain('NOT_EVALUATED');
    expect(html).toContain('title="NOT_EVALUATED"');
  });

  it('all 8 TerminalFailure codes render through the strip', async () => {
    for (const token of TERMINAL_FAILURES) {
      const html = await render(VerdictStripAstro, {
        verdict: 'NOT_EVALUATED',
        terminalFailure: token,
        asOf: '2026-12-08T12:00:00Z',
      });
      expect(html).toContain('Operational failure');
      expect(html).toContain(STATUS_PHRASES[token]);
    }
  });

  it('the strip no longer carries the config hash', async () => {
    const html = await render(VerdictStripAstro, {
      verdict: 'CONTEXT_SUFFICIENT',
      asOf: '2026-12-08T12:00:00Z',
    });
    expect(html).not.toContain('9f2ac1d4');
    expect(html).not.toContain('strip-config-hash');
  });

  it('renders the freshness line as Checked {as_of}', async () => {
    const html = await render(VerdictStripAstro, {
      verdict: 'CONTEXT_SUFFICIENT',
      asOf: '2026-12-08T12:00:00Z',
    });
    expect(html).toContain('Checked 2026-12-08T12:00:00Z');
  });
});

describe('Banner — role="note" and aria-label per SPEC-FE §6', () => {
  it('REPLAY carries the note role, aria-label, violet accent, times and original run ID', async () => {
    const html = await render(Banner, {
      kind: 'REPLAY',
      originalEvidenceTime: '2026-12-07T09:15:00Z',
      replayTime: '2026-12-08T10:30:00Z',
      originalRunId: 'run-20261207-0915',
    });
    expect(html).toContain('role="note"');
    expect(html).toContain('aria-label="recorded evidence, not live"');
    expect(html).toContain('replay');
    expect(html).toContain('2026-12-07T09:15:00Z');
    expect(html).toContain('2026-12-08T10:30:00Z');
    expect(html).toContain('run-20261207-0915');
    expect(html).toContain('REPLAY');
  });

  it('DEMO carries the note role and the demo aria-label', async () => {
    const html = await render(Banner, { kind: 'DEMO' });
    expect(html).toContain('role="note"');
    expect(html).toContain('aria-label="demo schedule, accelerated clock"');
    expect(html).toContain('DEMO SCHEDULE');
  });

  it('REPLAY omits optional fields when absent', async () => {
    const html = await render(Banner, { kind: 'REPLAY' });
    expect(html).not.toContain('banner-original-run-id');
  });
});

describe('RunTimelineStrip — one block per dimension', () => {
  const dims = ['acquire', 'sufficiency', 'narration', 'publish'];

  it('renders one block per state', async () => {
    const html = await render(RunTimelineStrip, {
      states: dims.map((dim) => ({ dim, token: 'SUCCEEDED' })),
    });
    expect(html.match(/data-testid="timeline-block"/g)).toHaveLength(4);
    for (const dim of dims) expect(html).toContain(`data-dim="${dim}"`);
    expect(html).not.toContain('data-terminated="true"');
  });

  it('a failed state terminates the strip', async () => {
    const html = await render(RunTimelineStrip, {
      states: [
        { dim: 'acquire', token: 'SUCCEEDED' },
        { dim: 'sufficiency', token: 'FAILED' },
        { dim: 'narration', token: 'SUCCEEDED' },
      ],
    });
    expect(html).toContain('data-terminated="true"');
    expect(html).toContain('data-dim="sufficiency"');
    expect(html).not.toContain('data-dim="narration"');
    expect(html).toContain('terminated');
  });

  it('a quiet run renders a full-length gray-blue strip', async () => {
    const html = await render(RunTimelineStrip, {
      states: dims.map((dim) => ({ dim, token: 'QUIET' })),
    });
    expect(html).toContain('data-quiet="true"');
    expect((html.match(/data-token="QUIET"/g) ?? []).length).toBe(4);
  });

  it('timeline strip tooltips and aria-labels read plain stage names', async () => {
    const html = await render(RunTimelineStrip, {
      states: [{ dim: 'TRIGGERED', token: 'SUCCEEDED' }],
    });
    expect(html).toContain('aria-label="scheduled tick fired: succeeded"');
    expect(html).toContain('data-dim="TRIGGERED"');
    // The raw enum survives only in the data attributes, never the text layer.
    expect(visible(html)).not.toContain('TRIGGERED');
    expect(html).not.toContain('>TRIGGERED');
  });

  it('tooltips are static and focus-reachable (tabindex, no client JS)', async () => {
    const html = await render(RunTimelineStrip, {
      states: [{ dim: 'acquire', token: 'SUCCEEDED' }],
    });
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('role="tooltip"');
    expect(html).toContain('focus-visible:ring-2');
    expect(html).not.toMatch(/<script/i);
  });
});

describe('DeliveryRow — all four states with the exact human labels', () => {
  const cases: Array<[string, RegExp, string?]> = [
    ['SENT', /data-delivery-status="SENT"[\s\S]*?sent/],
    ['PENDING', /data-delivery-status="PENDING"[\s\S]*?retrying/],
    ['FAILED', /data-delivery-status="FAILED"[\s\S]*?failed/],
    ['NOT_SENT', /data-delivery-status="NOT_SENT"[\s\S]*?no push trigger \(quiet tick \/ replay\)/],
  ];

  for (const [statusValue, pattern] of cases) {
    it(`${statusValue} renders its exact human label`, async () => {
      const html = await render(DeliveryRow, { deliveryStatus: statusValue });
      expect(html).toMatch(pattern);
      expect(html).toContain('<svg');
    });
  }

  it('SENT renders the channel prefix "TELEGRAM — sent"', async () => {
    const html = await render(DeliveryRow, { deliveryStatus: 'SENT' });
    expect(html).toContain('TELEGRAM');
    expect(html).toMatch(/TELEGRAM[\s\S]*?—[\s\S]*?sent/);
  });

  it('FAILED shows the failure reason; NOT_SENT shows no channel', async () => {
    const failed = await render(DeliveryRow, {
      deliveryStatus: 'FAILED',
      failureReason: 'push retry budget exhausted',
    });
    expect(failed).toContain('push retry budget exhausted');

    const notSent = await render(DeliveryRow, { deliveryStatus: 'NOT_SENT' });
    expect(notSent).not.toContain('TELEGRAM');
    expect(notSent).not.toContain('delivery-failure-reason');
  });
});

describe('Zero-JS register — no emoji anywhere (Lucide only)', () => {
  it('rendered output of every component contains no emoji characters', async () => {
    const emoji =
      /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}]/u;
    const htmls = await Promise.all([
      render(StatusPanel, { terminalFailure: 'RPC_UNVERIFIED', meaning: 'Verification failed.' }),
      render(VerdictStripAstro, {
        verdict: 'CONTEXT_SUFFICIENT',
        causeStatus: 'CAUSE_UNKNOWN',
        asOf: '2026-12-08T12:00:00Z',
      }),
      render(Banner, { kind: 'REPLAY', originalRunId: 'run-1' }),
      render(Banner, { kind: 'DEMO' }),
      render(RunTimelineStrip, { states: [{ dim: 'publish', token: 'FAILED' }] }),
      render(DeliveryRow, { deliveryStatus: 'SENT' }),
    ]);
    for (const html of htmls) expect(html).not.toMatch(emoji);
  });
});

describe('READER_LABELS — exhaustive over the entity unions', () => {
  const unions: readonly (readonly string[])[] = [
    ObservationClass.options,
    MissingDataCode.options,
    TimeRelation.options,
    CoverageState.options,
    HypothesisType.options,
    ['FULL'],
  ];
  const allowed = new Set(unions.flat());

  it('every enum option has a non-empty plain label', () => {
    for (const union of unions) {
      for (const code of union) {
        expect(READER_LABELS[code], `missing label for ${code}`).toBeTruthy();
      }
    }
  });

  it('readerLabel falls back to verbatim on non-own keys like constructor', () => {
    expect(readerLabel('constructor')).toBe('constructor');
    // The outcomeSentence failure-table lookup is guarded the same way.
    expect(
      outcomeSentence({ lifecycle: 'FAILED', verdict: null, terminalFailure: 'constructor', quiet: false }),
    ).toBe('This run ended without reaching a verdict, so no explanatory note was published.');
  });

  it('contains no key outside the unions', () => {
    for (const key of Object.keys(READER_LABELS)) {
      expect(allowed.has(key), `unexpected key ${key}`).toBe(true);
    }
  });
});

describe('STAGE_LABELS — exhaustive over RunStage.options', () => {
  it('every stage has a non-empty label and no key outside RunStage', () => {
    for (const stage of RunStage.options) {
      expect(STAGE_LABELS[stage], `missing label for ${stage}`).toBeTruthy();
    }
    const allowed = new Set<string>(RunStage.options);
    for (const key of Object.keys(STAGE_LABELS)) {
      expect(allowed.has(key), `unexpected key ${key}`).toBe(true);
    }
  });
});

describe('sourceLabel — endpoints and fallback', () => {
  it('maps the five substring rows and falls back to subject', () => {
    expect(sourceLabel('https://api.coingecko.com/api/v3/market_chart?x=1')).toBe(
      'CoinGecko price series',
    );
    expect(sourceLabel('https://api.coingecko.com/api/v3/news')).toBe('CoinGecko news');
    expect(sourceLabel('https://api.coingecko.com/api/v3/insights')).toBe('CoinGecko insights');
    expect(sourceLabel('https://api.geckoterminal.com/api/v2/networks/pools/abc')).toBe(
      'GeckoTerminal pool',
    );
    expect(sourceLabel('https://api.geckoterminal.com/api/v2/networks/pools/abc/trades')).toBe(
      'GeckoTerminal trades',
    );
    expect(sourceLabel('https://example.com/other', 'pool depth snapshot')).toBe(
      'pool depth snapshot',
    );
    expect(sourceLabel(undefined)).toBe('source detail');
    expect(sourceLabel('https://example.com/other')).toBe('source detail');
  });
});

describe('outcomeSentence — one sentence per typed state', () => {
  const FAILURE_SENTENCES: Record<string, string> = {
    IDENTITY_MISMATCH:
      'The run resolved a market that disagreed with the pre-registered target, so it stopped and published no explanatory note.',
    POOL_UNSUPPORTED:
      'The provider did not offer the pre-registered pool, so the run stopped and published no explanatory note.',
    DEPENDENCY_UNAVAILABLE:
      'The market data provider was unreachable, so this run published only a status record.',
    STALE_DATA: "The run's data was too stale to trust, so no explanatory note was published.",
    COVERAGE_INSUFFICIENT:
      'Candle coverage for the window was incomplete, so no explanatory note was published.',
    THIN_LIQUIDITY:
      'Pool liquidity sat below the configured floor, so no explanatory note was published.',
    RPC_UNVERIFIED:
      'This run could not verify its RPC evidence, so no note was published.',
    INTERNAL_ERROR:
      'The run hit an internal error and published no explanatory note.',
  };

  const enumTokens = new Set<string>([...TERMINAL_FAILURES, ...SufficiencyVerdict.options]);

  it('every terminal failure renders its exact sentence', () => {
    for (const failure of TERMINAL_FAILURES) {
      const sentence = outcomeSentence({
        lifecycle: 'FAILED',
        verdict: null,
        terminalFailure: failure,
        quiet: false,
      });
      expect(sentence).toBe(FAILURE_SENTENCES[failure]);
      for (const token of enumTokens) expect(sentence).not.toContain(token);
    }
  });

  it('renders the exact sentence for each remaining typed state', () => {
    const cases: [OutcomeInput, string][] = [
      [
        { lifecycle: 'FAILED', verdict: 'NOT_EVALUATED', quiet: false },
        'This run ended without reaching a verdict, so no explanatory note was published.',
      ],
      [
        { lifecycle: 'SUCCEEDED', verdict: 'INSUFFICIENT_EVIDENCE', quiet: false },
        'This run could not gather enough required evidence, so it published a status note instead of an explanation.',
      ],
      [
        { lifecycle: 'SUCCEEDED', verdict: 'CONTEXT_SUFFICIENT', quiet: true },
        'No configured move was found in closed 15-minute candles — the run published a quiet baseline status.',
      ],
      [
        { lifecycle: 'SUCCEEDED', verdict: 'CONTEXT_SUFFICIENT', quiet: false },
        'A configured move was found — the note below states what changed, and leaves the cause explicitly unknown.',
      ],
      [
        { lifecycle: 'SUCCEEDED', verdict: 'CONTEXT_SUFFICIENT', quiet: false, sourcesMissing: true },
        'A configured move was found — the note below states what changed, and leaves the cause explicitly unknown. News and social sources were unavailable, and the note discloses it.',
      ],
      [{ lifecycle: 'RUNNING', verdict: null, quiet: false }, 'Run in progress — nothing is published yet.'],
    ];
    for (const [input, expected] of cases) {
      expect(outcomeSentence(input)).toBe(expected);
      for (const token of enumTokens) expect(outcomeSentence(input)).not.toContain(token);
    }
  });
});

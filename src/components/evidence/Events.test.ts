/* Component tests for Task 51 (SPEC-FE §4.3/§4.4/§4.7): the events timeline
 * keeps titles inside the labeled SOURCE TEXT block and marks AFTER_MOVE and
 * TIME_UNKNOWN as unable to explain the initial move; hypothesis cards render
 * one card per emitted hypothesis with an alternative link; coverage-forbidden
 * hypothesis types never render; the UNKNOWN quiet card appears only on a move
 * run whose sufficiency emitted zero hypotheses — a quiet run never renders it
 * (SPEC-BE §12.3 keep-silent rule). Rendered through the Astro container API
 * (zero-JS register). */
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { describe, expect, it } from 'vitest';

import type { Event, Hypothesis, Sufficiency } from '../../lib/entities';

import EventsTimeline from './EventsTimeline.astro';
import HypothesisCards from './HypothesisCards.astro';
import SourceTextBlock from './SourceTextBlock.astro';

/** Container + render helper (created once per suite run). */
const container = await AstroContainer.create();

/** Renders a component to HTML with the given props. */
async function render(component: unknown, props: Record<string, unknown>): Promise<string> {
  return container.renderToString(component as never, { props });
}

const hash = 'a'.repeat(64);

const event = (over: Partial<Event> & Pick<Event, 'event_id' | 'time_relation'>): Event => ({
  class: 'NEWS',
  title: 'Protocol announces v2 upgrade',
  source_name: 'Example News',
  source_url: 'https://example.com/news/1',
  event_time: '2026-12-08T11:50:00Z',
  posted_at: '2026-12-08T11:51:00Z',
  retrieved_at: '2026-12-08T12:05:00Z',
  related_coin_ids: ['solana'],
  content_hash: hash,
  trust: 'UNTRUSTED_SOURCE_TEXT',
  source_text: true,
  ...over,
});

const hypothesis = (over: Partial<Hypothesis> & Pick<Hypothesis, 'hypothesis_id' | 'type'>): Hypothesis => ({
  status: 'UNPROVEN',
  supporting_fact_ids: [],
  supporting_event_ids: ['EV:1'],
  contradictory_fact_ids: [],
  contradictory_event_ids: [],
  alternative_hypothesis_ids: ['HYP:BROAD_MARKET_CONTEXT'],
  ...over,
});

const sufficiency = (over: Partial<Sufficiency> = {}): Sufficiency => ({
  verdict: 'CONTEXT_SUFFICIENT',
  required_checks: [],
  missing_required: [],
  missing_optional: [],
  allowed_note_class: 'EXPLANATORY',
  graph_hash: '0'.repeat(64),
  deterministic_reasons: ['hypothesis_candidates:0'],
  ...over,
});

describe('EventsTimeline — TIME_RELATION badges', () => {
  it('AFTER_MOVE and TIME_UNKNOWN badges carry the cannot-explain marker', async () => {
    const html = await render(EventsTimeline, {
      events: [
        event({ event_id: 'EV:A', time_relation: 'AFTER_MOVE' }),
        event({ event_id: 'EV:U', time_relation: 'TIME_UNKNOWN' }),
        event({ event_id: 'EV:B', time_relation: 'BEFORE_MOVE' }),
      ],
      attribution: 'Event listings quoted from third-party feeds.',
    });
    expect(html).toContain('cannot explain the initial move');
    // Exactly two marked items (AFTER_MOVE + TIME_UNKNOWN), never the eligible ones.
    expect(html.match(/cannot explain the initial move/g)).toHaveLength(2);
    const after = html.slice(html.indexOf('EV:A'));
    expect(after).toContain('cannot explain the initial move');
    expect(after).toContain('after the move');
    const unknown = html.slice(html.indexOf('EV:U'));
    expect(unknown).toContain('cannot explain the initial move');
    expect(unknown).toContain('time unknown');
    const before = html.slice(html.indexOf('EV:B'));
    expect(before).not.toContain('cannot explain the initial move');
  });

  it('time-relation badges render plain labels with the code in title', async () => {
    const html = await render(EventsTimeline, {
      events: [
        event({ event_id: 'EV:B', time_relation: 'BEFORE_MOVE' }),
        event({ event_id: 'EV:Q', time_relation: 'QUIET_BASELINE' }),
      ],
      attribution: 'Event listings quoted from third-party feeds.',
    });
    const before = html.slice(html.indexOf('EV:B'));
    expect(before).toContain('before the move');
    expect(before).toContain('title="BEFORE_MOVE"');
    const quiet = html.slice(html.indexOf('EV:Q'));
    expect(quiet).toContain('quiet baseline');
    expect(quiet).toContain('title="QUIET_BASELINE"');
  });

  it('renders a semantic list with attribution from props only', async () => {
    const html = await render(EventsTimeline, {
      events: [event({ event_id: 'EV:B', time_relation: 'BEFORE_MOVE' })],
      attribution: 'Event listings quoted from third-party feeds.',
    });
    expect(html).toContain('<ol');
    expect(html).toContain('Event listings quoted from third-party feeds.');
  });
});

describe('SourceTextBlock — labeled untrusted source text', () => {
  it('source title renders only inside a labeled SOURCE TEXT block', async () => {
    const html = await render(EventsTimeline, {
      events: [event({ event_id: 'EV:B', time_relation: 'BEFORE_MOVE', title: 'Protocol announces v2 upgrade' })],
      attribution: 'Event listings quoted from third-party feeds.',
    });
    expect(html).toContain('SOURCE TEXT');
    expect(html).toContain('not an agent assertion');
    // The title occurs exactly once — inside the block, never as agent prose.
    expect(html.match(/Protocol announces v2 upgrade/g)).toHaveLength(1);
    const block = html.slice(html.indexOf('SOURCE TEXT'), html.indexOf('SOURCE TEXT') + 2500);
    expect(block).toContain('Protocol announces v2 upgrade');
    // Distinct treatment: dashed border + italic typography (§4.7).
    expect(html).toContain('border-dashed');
    expect(html).toContain('italic');
  });

  it('renders posted time in tabular-nums mono and the source name', async () => {
    const html = await render(SourceTextBlock, {
      title: 'Whale moves 2M tokens',
      source: 'Onchain Explorer',
      postedAt: '2026-12-08T11:51:00Z',
    });
    expect(html).toContain('Whale moves 2M tokens');
    expect(html).toContain('Onchain Explorer');
    expect(html).toContain('2026-12-08T11:51:00Z');
    expect(html).toContain('tabular-nums');
  });
});

describe('HypothesisCards — emitted cards, coverage suppression, quiet card', () => {
  it('hypothesis card lists at least one alternative link', async () => {
    const html = await render(HypothesisCards, {
      hypotheses: [
        hypothesis({
          hypothesis_id: 'HYP:TOKEN_SPECIFIC_REPORT',
          type: 'TOKEN_SPECIFIC_REPORT',
          supporting_fact_ids: ['F:1'],
          contradictory_event_ids: ['EV:A'],
        }),
      ],
      sufficiency: sufficiency({ deterministic_reasons: ['hypothesis_candidates:1'] }),
    });
    expect(html).toContain('token-specific report');
    expect(html).toContain('title="TOKEN_SPECIFIC_REPORT"');
    expect(html).toContain('UNPROVEN');
    expect(html).toContain('F:1');
    expect(html).toContain('EV:A');
    expect(html.match(/data-testid="alternative-link"/g)?.length).toBeGreaterThanOrEqual(1);
    expect(html).toContain('#HYP:BROAD_MARKET_CONTEXT');
  });

  it('truncated-coverage fixture renders zero pool-activity/anomaly cards', async () => {
    const html = await render(HypothesisCards, {
      hypotheses: [
        hypothesis({ hypothesis_id: 'HYP:CATEGORY_CONTEXT', type: 'CATEGORY_CONTEXT' }),
        hypothesis({ hypothesis_id: 'HYP:BROAD_MARKET_CONTEXT', type: 'BROAD_MARKET_CONTEXT' }),
      ],
      sufficiency: sufficiency({ deterministic_reasons: ['hypothesis_candidates:2'] }),
    });
    expect(html.match(/data-testid="hypothesis-card"/g)).toHaveLength(2);
    expect(html).toContain('category context');
    expect(html).toContain('broad market context');
    expect(html).not.toContain('pool activity context');
    expect(html).not.toContain('anomalous trade context');
  });

  it('move run with zero emitted hypotheses renders the UNKNOWN quiet card with its exact sentence', async () => {
    const html = await render(HypothesisCards, {
      hypotheses: [],
      sufficiency: sufficiency(),
    });
    expect(html).toContain('UNKNOWN');
    expect(html).toContain('available evidence does not support a candidate explanation');
    expect(html.match(/data-testid="hypothesis-card"/g)).toBeNull();
    expect(html).toContain('data-testid="unknown-quiet-card"');
  });

  it('quiet fixture renders zero hypothesis cards and never the UNKNOWN card', async () => {
    const html = await render(HypothesisCards, {
      hypotheses: [],
      sufficiency: sufficiency(),
      moveRun: false,
    });
    expect(html.match(/data-testid="hypothesis-card"/g)).toBeNull();
    expect(html).not.toContain('data-testid="unknown-quiet-card"');
    expect(html).not.toContain('available evidence does not support a candidate explanation');
  });
});

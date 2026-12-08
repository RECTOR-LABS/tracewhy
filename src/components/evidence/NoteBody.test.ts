/* NoteBody unit tests (Task 53): the numeric-wrap boundary rule — a fact's
 * value wraps only when it is not part of a longer decimal in the sentence
 * (hash fidelity on the only prose surface), and matching values wrap with
 * the cited fact's id. Rendered through the Astro container API. */

import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { describe, expect, it } from 'vitest';

import type { Note } from '../../lib/entities';
import type { EvidenceGraph } from '../../lib/graph/graph';

import NoteBody from './NoteBody.astro';

const container = await AstroContainer.create();

const T = '2026-12-05T00:00:00.000Z';
const sha = (seed: string): string => 'a'.repeat(64);

const observation = (factId: string, value: string) => ({
  fact_id: factId,
  run_id: 'r1',
  class: 'DERIVED_OBSERVATION',
  subject: `subject:${factId}`,
  value,
  unit: '',
  as_of: T,
  source_call_ids: [],
  provisional: false,
  stale: false,
  truncated: false,
});

const graph = (observations: ReturnType<typeof observation>[]) =>
  ({
    schemaVersion: '1.0.0',
    runId: 'r1',
    observations,
    events: [],
    chainFacts: [],
    missing: [],
    moveInterval: null,
    tradeCoverage: null,
    hypotheses: [],
    sufficiency: {
      verdict: 'CONTEXT_SUFFICIENT',
      required_checks: [],
      missing_required: [],
      missing_optional: [],
      allowed_note_class: 'EXPLANATORY',
      graph_hash: sha('g'),
      deterministic_reasons: [],
    },
  }) as EvidenceGraph;

const note = (facts: string[]): Note =>
  ({
    note_id: 'note:r1',
    run_id: 'r1',
    mode: 'LIVE',
    evidence_anchor: sha('g'),
    headline: facts[0] ?? 'headline',
    facts: facts.slice(1),
    contemporaneous_event_ids: [],
    candidate_hypothesis_ids: [],
    missing_or_unknown_text: 'unknown line',
    verdict: 'CONTEXT_SUFFICIENT',
    cause_unknown: 'CAUSE_UNKNOWN',
    word_count: 10,
    narration_mode: 'FALLBACK',
    sentence_plan_hash: sha('p'),
    model_version: 'deterministic',
    prompt_version: 'PROMPT_V1',
    validation_report: { ok: true, violations: [] },
    attribution: { coingecko_market: 'cg', geckoterminal: 'gt', solana_rpc: 'rpc' },
    source_text_sections: [],
  }) as Note;

const render = async (facts: string[], observations: ReturnType<typeof observation>[]): Promise<string> =>
  container.renderToString(NoteBody as never, { props: { note: note(facts), graph: graph(observations) } });

describe('NoteBody — numeric wrap boundaries', () => {
  it('wraps a matching value with its fact id, unit kept outside the span', async () => {
    const html = await render(['up 3.42% today'], [observation('F-move', '3.42')]);
    expect(html).toContain('<span data-fact-id="F-move">3.42</span>%');
  });

  it('never splits a longer decimal: fact 67 does not wrap inside 67.5%', async () => {
    const html = await render(['volume rose 67.5% today'], [observation('F-67', '67')]);
    expect(html).not.toContain('<span data-fact-id="F-67">67</span>.5');
    expect(html).toContain('67.5%');
    // The longer value, when it IS the fact, wraps whole.
  });

  it('the longer fact wraps whole when it matches the full decimal', async () => {
    const html = await render(['volume rose 67.5% today'], [observation('F-675', '67.5')]);
    expect(html).toContain('<span data-fact-id="F-675">67.5</span>%');
  });

  it('prefix digits do not match: fact 5 does not wrap inside 45', async () => {
    const html = await render(['about 45 trades'], [observation('F-5', '5')]);
    expect(html).not.toContain('<span data-fact-id="F-5">5</span>');
    expect(html).toContain('45');
  });
});

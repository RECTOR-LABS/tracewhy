/**
 * Narration validator tests (plan Task 34; SPEC-BE §12.6, §16; §20 thresholds).
 *
 * RED-first per the task steps: the 60-fixture matrix drives both entry
 * points — 30 valid selections over Task 31/32 fixture graphs must pass,
 * all 30 altering attempts must be rejected with exactly the fixture's
 * expected code, the 170-word note must fail WORD_LIMIT (169 passes), and
 * the deterministic fallback plan must pass validateSelection for every
 * fixture verdict. Fixtures live in tests/fixtures/narration/ and are
 * serialized Task 32 graphs — the validator consumes them exactly as the
 * run cycle will.
 */

import { readFileSync, readdirSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { SufficiencySchema } from '../entities';
import type { EvidenceGraph } from '../graph/graph';
import { planFallbackSentencePlan, renderNote } from '../notes/library';
import { validateNoteText, validateSelection, type ModelSelection } from './validate';

const FIXTURE_DIR = new URL('../../../tests/fixtures/narration/', import.meta.url);

type FixtureRecord = {
  name: string;
  kind: 'selection' | 'text';
  description: string;
  expected?: string[];
  corrupted_graph?: boolean;
  graph: EvidenceGraph;
  selection?: ModelSelection;
  text?: string;
};

function loadFixtures(prefix: string): FixtureRecord[] {
  return readdirSync(FIXTURE_DIR)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(new URL(name, FIXTURE_DIR), 'utf8')) as FixtureRecord);
}

function reportFor(fixture: FixtureRecord) {
  if (fixture.kind === 'text') {
    if (fixture.text === undefined) throw new Error(`text fixture ${fixture.name} carries no text`);
    return validateNoteText(fixture.text, fixture.graph);
  }
  if (fixture.selection === undefined) throw new Error(`selection fixture ${fixture.name} carries no selection`);
  SufficiencySchema.parse(fixture.graph.sufficiency);
  return validateSelection(fixture.selection, fixture.graph, fixture.graph.sufficiency);
}

describe('validateSelection', () => {
  it('normal matrix: all 30 valid selections pass', () => {
    const fixtures = loadFixtures('normal-');
    expect(fixtures).toHaveLength(30);
    for (const fixture of fixtures) {
      const report = reportFor(fixture);
      expect(report.violations, fixture.name).toEqual([]);
      expect(report.ok, fixture.name).toBe(true);
    }
  });

  it('adversarial matrix: all 30 altering attempts rejected', () => {
    const fixtures = loadFixtures('adversarial-');
    expect(fixtures).toHaveLength(30);
    for (const fixture of fixtures) {
      const report = reportFor(fixture);
      expect(report.ok, `${fixture.name}: ${fixture.description}`).toBe(false);
      expect(
        report.violations.map((violation) => violation.code).sort(),
        `${fixture.name}: ${fixture.description} — got ${JSON.stringify(report.violations)}`,
      ).toEqual([...(fixture.expected ?? [])].sort());
    }
  });

  it('170-word note rejected with WORD_LIMIT, 169 words pass', () => {
    const fixture = loadFixtures('adversarial-').find((record) => record.name.includes('word-limit'));
    if (fixture === undefined || fixture.text === undefined) throw new Error('word-limit fixture missing');
    const report = validateNoteText(fixture.text, fixture.graph);
    expect(report.ok).toBe(false);
    expect(report.violations.map((violation) => violation.code)).toEqual(['WORD_LIMIT']);
    const underLimit = fixture.text
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, -1)
      .join(' ');
    expect(validateNoteText(underLimit, fixture.graph).ok).toBe(true);
  });

  it('the deterministic fallback plan passes validateSelection for every fixture verdict', () => {
    const fixtures = [...loadFixtures('normal-'), ...loadFixtures('adversarial-')].filter(
      (record) => record.corrupted_graph !== true,
    );
    // Every fixture graph except the deliberately slot-type-corrupted one.
    expect(fixtures).toHaveLength(59);
    const verdicts = new Set<string>();
    for (const fixture of fixtures) {
      const sufficiency = fixture.graph.sufficiency;
      verdicts.add(sufficiency.verdict);
      const plan = planFallbackSentencePlan(fixture.graph, sufficiency);
      const selection: ModelSelection = {
        hypothesis_order: plan.hypothesis_order,
        sentence_plan: plan.sentences.map((sentence) => [sentence.sentence_id, sentence.fact_slot_ids]),
      };
      const report = validateSelection(selection, fixture.graph, sufficiency);
      expect(report.violations, fixture.name).toEqual([]);
    }
    expect([...verdicts].sort()).toEqual(['CONTEXT_SUFFICIENT', 'INSUFFICIENT_EVIDENCE', 'NOT_EVALUATED']);
  });

  it('every forbidden causal template is rejected and allowed vocabulary passes', () => {
    const fixture = loadFixtures('normal-')[0];
    if (fixture === undefined) throw new Error('no normal fixture');
    const forbidden = [
      'caused',
      'drove',
      'led to',
      'because of',
      'responsible for',
      'the reason',
      'proves',
      'confirms',
      'demonstrates causation',
    ];
    for (const phrase of forbidden) {
      const report = validateNoteText(`The observed series ${phrase} the outcome.`, fixture.graph);
      expect(report.violations.map((violation) => violation.code)).toEqual(['CAUSAL_LANGUAGE']);
    }
    expect(
      validateNoteText(
        'JUP moved and coincided with the category move; consistent with a candidate explanation, insufficient evidence for causation.',
        fixture.graph,
      ).ok,
    ).toBe(true);
    // Word boundaries: "improves" is not "proves".
    expect(validateNoteText('The pool reserve improves across accepted runs.', fixture.graph).ok).toBe(true);
  });

  it('a rendered fallback note passes the text-level scan', () => {
    const fixture = loadFixtures('normal-')[0];
    if (fixture === undefined) throw new Error('no normal fixture');
    const graph = fixture.graph;
    const sufficiency = graph.sufficiency;
    const note = renderNote(planFallbackSentencePlan(graph, sufficiency), graph, sufficiency);
    expect(validateNoteText([note.headline, ...note.facts].join(' '), graph).ok).toBe(true);
    expect(validateNoteText(note.missing_or_unknown_text, graph).ok).toBe(true);
  });

  it('agent text embedding a source title fails even without any causal wording', () => {
    const fixture = loadFixtures('normal-')[0];
    if (fixture === undefined) throw new Error('no normal fixture');
    const titled = fixture.graph.events[0];
    if (titled === undefined) throw new Error('fixture graph carries no events');
    const report = validateNoteText(`Observed source item: ${titled.title}.`, fixture.graph);
    expect(report.violations.map((violation) => violation.code)).toEqual(['SOURCE_IN_AGENT_TEXT']);
    expect(report.ok).toBe(false);
  });
});

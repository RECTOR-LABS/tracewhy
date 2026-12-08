/* Task 54 RED→GREEN — the runs-index island under @testing-library/react on
 * props fixtures. jsdom project (vitest.config.ts `island`).
 *
 * Pinned behaviors:
 * - filter state serializes to URL params (history.replaceState) and restores
 *   from `location.search`;
 * - zero-run renders the designed Empty state;
 * - the command menu lists run IDs;
 * - TrackerRow renders one block per dimension with tooltip labels;
 * - no island source file carries a network-I/O token — the §9.1 rule 1
 *   static scan (`connect-src 'none'`). */
// @vitest-environment jsdom

import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import type { RunsIndexEntry } from '../../lib/public/load';
import { RunsIndexIsland } from './RunsIndexIsland';
import { TrackerRow } from './TrackerRow';
import { defaultFilter, filterFromSearch, filterToSearch, runTrackerStates, matchesFilter } from './data';

// jsdom lacks ResizeObserver, which cmdk measures with — a stub is enough.
// The vitest jsdom environment is per-file, so no teardown is needed.
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  // cmdk scrolls the selected item; jsdom implements no layout.
  Element.prototype.scrollIntoView ??= () => {};
});
afterEach(cleanup);

const entry = (overrides: Partial<RunsIndexEntry>): RunsIndexEntry => ({
  run_id: '00000000-0000-4000-8000-00000000000a',
  scheduled_at: '2026-12-05T23:45:00.000Z',
  mode: 'LIVE',
  lifecycle: 'SUCCEEDED',
  sufficiency_verdict: 'CONTEXT_SUFFICIENT',
  narration_status: 'LLM_ACCEPTED',
  delivery_status: 'SENT',
  config_hash: 'c0ffee00',
  note_hash: 'deadbeef',
  graph_hash: 'baadf00d',
  ...overrides,
});

const FIXTURES: RunsIndexEntry[] = [
  entry({}),
  entry({ run_id: '00000000-0000-4000-8000-00000000000b', lifecycle: 'FAILED', sufficiency_verdict: null, narration_status: null, delivery_status: 'NOT_SENT' }),
  entry({ run_id: '00000000-0000-4000-8000-00000000000c', lifecycle: 'RUNNING', sufficiency_verdict: 'NOT_EVALUATED', delivery_status: 'PENDING' }),
];

describe('URL-serialized triage state', () => {
  it('filter state serializes to URL params and restores', () => {
    expect(filterToSearch(defaultFilter())).toBe('');
    expect(filterToSearch({ lifecycle: 'FAILED', delivery: ['SENT', 'PENDING'] })).toBe(
      'status=FAILED&delivery=SENT%2CPENDING',
    );
    const restored = filterFromSearch('?status=FAILED&delivery=SENT,PENDING');
    expect(restored).toEqual({ lifecycle: 'FAILED', delivery: ['SENT', 'PENDING'] });
    // Unknown values fall back to defaults instead of pinning garbage.
    expect(filterFromSearch('?status=WEIRD&delivery=NOPE')).toEqual(defaultFilter());
  });

  it('a filter interaction rewrites location.search and the list follows', async () => {
    render(<RunsIndexIsland runs={FIXTURES} />);
    expect(screen.getAllByTestId('run-row')).toHaveLength(3);
    fireEvent.change(screen.getByTestId('filter-select'), { target: { value: 'FAILED' } });
    await waitFor(() => {
      expect(window.location.search).toBe('?status=FAILED');
    });
    expect(screen.getAllByTestId('run-row')).toHaveLength(1);
  });

  it('a bookmarked query string restores the filtered view after hydration', async () => {
    window.history.replaceState(null, '', '/runs/?delivery=NOT_SENT');
    render(<RunsIndexIsland runs={FIXTURES} />);
    // The first render shows the unfiltered SSR view; the mount effect then
    // restores the deep link without wiping it.
    await waitFor(() => {
      expect(screen.getAllByTestId('run-row')).toHaveLength(1);
    });
    expect(window.location.search).toBe('?delivery=NOT_SENT');
    expect(screen.getByTestId('tracker-row')).toHaveAttribute('data-run-id', '00000000-0000-4000-8000-00000000000b');
    expect(screen.getByTestId('delivery-multi-input')).toHaveValue('NOT_SENT');
  });

  it('keyboard entry into the delivery input keeps typed commas and partial values', () => {
    render(<RunsIndexIsland runs={FIXTURES} />);
    const input = screen.getByTestId('delivery-multi-input');
    fireEvent.change(input, { target: { value: 'SENT' } });
    fireEvent.change(input, { target: { value: 'SENT,' } });
    // The raw text survives the re-render, so a second value can be typed.
    expect(input).toHaveValue('SENT,');
    // And completing the pair filters on both values.
    fireEvent.change(input, { target: { value: 'SENT,PENDING' } });
    expect(input).toHaveValue('SENT,PENDING');
    expect(screen.getAllByTestId('run-row')).toHaveLength(2);
    expect(window.location.search).toContain('SENT%2CPENDING');
  });

  it('the triage predicate filters lifecycle and delivery independently', () => {
    expect(matchesFilter(FIXTURES[0]!, { lifecycle: 'ALL', delivery: [] })).toBe(true);
    expect(matchesFilter(FIXTURES[0]!, { lifecycle: 'FAILED', delivery: [] })).toBe(false);
    expect(matchesFilter(FIXTURES[2]!, { lifecycle: 'ALL', delivery: ['PENDING'] })).toBe(true);
    expect(matchesFilter(FIXTURES[2]!, { lifecycle: 'ALL', delivery: ['SENT'] })).toBe(false);
  });
});

describe('designed states', () => {
  it('zero-run renders Empty', () => {
    render(<RunsIndexIsland runs={[]} />);
    expect(screen.getByTestId('runs-index-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('run-row')).not.toBeInTheDocument();
  });

  it('null props render the Skeleton loading state', () => {
    render(<RunsIndexIsland runs={null} />);
    expect(screen.getByTestId('runs-index-loading')).toBeInTheDocument();
    expect(screen.getByTestId('runs-index-loading').childElementCount).toBe(3);
  });
});

describe('command menu', () => {
  it('command menu lists run IDs', async () => {
    render(<RunsIndexIsland runs={FIXTURES} />);
    fireEvent.click(screen.getByTestId('command-open'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toBeInTheDocument();
    for (const run of FIXTURES) {
      expect(screen.getAllByTestId('command-item').map((item) => item.textContent)).toContain(run.run_id);
    }
    fireEvent.change(screen.getByRole('combobox'), { target: { value: FIXTURES[1]!.run_id } });
    expect(screen.getAllByTestId('command-item')).toHaveLength(1);
  });
});

describe('TrackerRow', () => {
  it('TrackerRow renders one block per dimension with tooltip labels', () => {
    const states = runTrackerStates(FIXTURES[0]!);
    expect(states).toEqual([
      { dim: 'narration', token: 'LLM_ACCEPTED' },
      { dim: 'publish', token: 'SUCCEEDED' },
      { dim: 'delivery', token: 'SENT' },
    ]);
    render(<TrackerRow runId={FIXTURES[0]!.run_id} states={states} replayBadge={null} />);
    const blocks = screen.getAllByTestId('tracker-block');
    expect(blocks).toHaveLength(3);
    expect(screen.getByLabelText('narration: note accepted')).toBeInTheDocument();
    expect(screen.getByLabelText('publish: succeeded')).toBeInTheDocument();
    expect(screen.getByLabelText('delivery: sent to channel')).toBeInTheDocument();
    // §14 amendment not planned: no per-stage blocks, no per-step score deltas.
    expect(document.querySelectorAll('[data-testid="tracker-block"][data-dim]').length).toBe(3);
    expect(screen.queryByTestId('tracker-replay-badge')).not.toBeInTheDocument();
  });

  it('a quiet run renders the NOT_SENT token label and a replay run renders its badge', () => {
    const quiet = runTrackerStates(
      entry({ lifecycle: 'SUCCEEDED', narration_status: null, delivery_status: 'NOT_SENT', mode: 'REPLAY' }),
    );
    expect(quiet.some((state) => state.token === 'NOT_SENT')).toBe(true);
    render(<TrackerRow runId="r" states={quiet} replayBadge={{ label: 'replay' }} />);
    expect(screen.getByLabelText('delivery: quiet, nothing configured moved')).toBeInTheDocument();
    expect(screen.getByTestId('tracker-replay-badge')).toBeInTheDocument();
  });
});

describe('§9.1 rule 1 static scan', () => {
  it('no fetch/XHR/WebSocket/EventSource token appears in any island source file', () => {
    const dir = join(process.cwd(), 'src/components/index');
    const files = [
      'RunsIndexIsland.tsx',
      'TrackerRow.tsx',
      'data.ts',
      ...readdirSync(join(dir, '../ui'))
        .filter((name) => name.endsWith('.tsx') || name.endsWith('.ts'))
        .map((name) => `../ui/${name}`),
    ];
    const tokens = ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource'];
    for (const file of files) {
      const source = readFileSync(join(dir, file), 'utf8');
      // Strip block and line comments before scanning so this test's own
      // documentation never trips the scanner.
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      for (const token of tokens) {
        expect(code.includes(token), `${file} carries a network-I/O token (${token})`).toBe(false);
      }
    }
  });
});

/* RunsIndexIsland (Task 54; SPEC-FE §9.1 island register): the /runs/ index
 * hydrated from SSR-serialized props only — no network I/O, ever
 * (`connect-src 'none'`). Status triage serializes to URL params via
 * history.replaceState; the command menu jumps between runs with plain
 * top-level navigation. */

import { useEffect, useMemo, useRef, useState } from 'react';

import type { RunsIndexEntry } from '../../lib/public/load';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '../ui/command';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '../ui/empty';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '../ui/accordion';
import { Separator } from '../ui/separator';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../ui/sheet';
import { Skeleton } from '../ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';

import {
  DELIVERY_OPTIONS,
  LIFECYCLE_OPTIONS,
  applyFilter,
  defaultFilter,
  replayBadge,
  filterFromSearch,
  filterToSearch,
  runOneLiner,
  runTrackerStates,
  tokenLabel,
  type FilterState,
} from './data';
import { TrackerRow } from './TrackerRow';

export interface RunsIndexIslandProps {
  /** The Task 42 index projection, SSR-serialized; null renders the loading state. */
  runs: RunsIndexEntry[] | null;
}

export function RunsIndexIsland({ runs }: RunsIndexIslandProps) {
  // SSR and the first client render agree on the default filter; the URL is
  // restored in a mount effect (below) so hydration never mismatches.
  const [filter, setFilter] = useState<FilterState>(defaultFilter);
  const [deliveryText, setDeliveryText] = useState('');
  const [commandOpen, setCommandOpen] = useState(false);
  const [openRunId, setOpenRunId] = useState<string | null>(null);
  // Whether the mount effect has consumed location.search; the URL-write
  // effect must not run before that or it would wipe a deep-linked query.
  const hydrated = useRef(false);

  // Restore a deep-linked query once on mount (client only — SSR rendered
  // the default view, so this runs after hydration and never mismatches).
  // setState in an effect is the sanctioned post-hydration adjustment here:
  // the first client render must match the server HTML exactly.
  useEffect(() => {
    const restored = filterFromSearch(window.location.search);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- post-hydration URL restore: the first client render must match the server HTML exactly
    setFilter(restored);
    setDeliveryText(restored.delivery.join(','));
    hydrated.current = true;
  }, []);

  // URL-serialized triage state: every filter change rewrites the query
  // string in place so a bookmark or reload restores the same view. The
  // first run (same flush as the mount restore) is skipped: it would
  // momentarily rewrite a deep-linked URL to query-less before the restore
  // lands.
  const urlWriteRan = useRef(false);
  useEffect(() => {
    if (!hydrated.current || !urlWriteRan.current) {
      urlWriteRan.current = true;
      return;
    }
    const query = filterToSearch(filter);
    const url = `${window.location.pathname}${query === '' ? '' : `?${query}`}`;
    window.history.replaceState(null, '', url);
  }, [filter]);

  const visible = useMemo(() => (runs === null ? [] : applyFilter(runs, filter)), [runs, filter]);
  const openRun = useMemo(
    () => (runs === null ? null : (runs.find((run) => run.run_id === openRunId) ?? null)),
    [runs, openRunId],
  );

  return (
    <div className="flex flex-col gap-4" data-testid="runs-index-island">
      <div className="flex flex-wrap items-center gap-2">
        <label className="font-mono text-2xs text-content-muted" htmlFor="runs-status-filter">
          status
        </label>
        <select
          id="runs-status-filter"
          data-testid="filter-select"
          value={filter.lifecycle}
          onChange={(event) => setFilter({ ...filter, lifecycle: event.target.value })}
          className="h-7 rounded-md border border-border-default bg-bg-subtle px-2 font-mono text-2xs text-content-default"
        >
          {LIFECYCLE_OPTIONS.map((option) => (
            <option key={option} value={option}>
              {tokenLabel(option)}
            </option>
          ))}
        </select>
        <label className="font-mono text-2xs text-content-muted" htmlFor="runs-delivery-filter">
          delivery
        </label>
        <input
          id="runs-delivery-filter"
          data-testid="delivery-multi-input"
          value={deliveryText}
          placeholder={DELIVERY_OPTIONS.join(',')}
          onChange={(event) => {
            const text = event.target.value;
            setDeliveryText(text);
            setFilter({
              ...filter,
              delivery: text
                .split(',')
                .map((value) => value.trim())
                .filter((value) => (DELIVERY_OPTIONS as readonly string[]).includes(value)),
            });
          }}
          className="h-7 w-44 rounded-md border border-border-default bg-bg-subtle px-2 font-mono text-2xs text-content-default placeholder:text-content-muted"
        />
        <Button variant="outline" size="sm" onClick={() => setCommandOpen(true)} data-testid="command-open">
          Jump to run
        </Button>
        <CommandDialog open={commandOpen} onOpenChange={setCommandOpen}>
          <CommandInput placeholder="Type a run id" />
          <CommandList>
            <CommandEmpty>No run matches.</CommandEmpty>
            <CommandGroup heading="runs">
              {(runs ?? []).map((run) => (
                <CommandItem
                  key={run.run_id}
                  value={run.run_id}
                  data-testid="command-item"
                  onSelect={() => {
                    setCommandOpen(false);
                    window.location.assign(`/runs/${run.run_id}/`);
                  }}
                >
                  {run.run_id}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </CommandDialog>
      </div>

      {runs === null ? (
        <div className="flex flex-col gap-2" data-testid="runs-index-loading">
          {[0, 1, 2].map((row) => (
            <Skeleton key={row} className="h-10 w-full" />
          ))}
        </div>
      ) : visible.length === 0 ? (
        <Empty data-testid="runs-index-empty">
          <EmptyHeader>
            <EmptyTitle>No runs match this view</EmptyTitle>
            <EmptyDescription>Adjust the status triage or clear the delivery filter.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" size="sm" onClick={() => {
              setFilter(defaultFilter());
              setDeliveryText('');
            }}>
              Reset triage
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <div className="flex flex-col gap-2">
          {visible.map((run) => {
            const badge = replayBadge(run);
            return (
              <Card key={run.run_id} data-testid="run-row">
                <CardHeader className="flex-row items-center justify-between">
                  <CardTitle className="flex items-center gap-2">
                    {/* Reader-first (Task 5): the lifecycle renders plain; the
                     * raw code survives only in the title (layer 2). */}
                    <Badge
                      variant={
                        run.lifecycle === 'SUCCEEDED'
                          ? 'success'
                          : run.lifecycle === 'FAILED'
                            ? 'error'
                            : 'info'
                      }
                      title={run.lifecycle}
                    >
                      {tokenLabel(run.lifecycle)}
                    </Badge>
                    <span className="font-mono text-2xs text-content-muted">{run.scheduled_at}</span>
                  </CardTitle>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setOpenRunId(run.run_id)}
                    data-testid={`run-preview-${run.run_id}`}
                  >
                    Preview
                  </Button>
                </CardHeader>
                <CardContent className="flex flex-col gap-2">
                  {/* Reader-first (Task 5): the plain one-liner leads the row —
                   * the `verdict: {enum}` line is gone. */}
                  <p className="text-2xs leading-relaxed text-content-default">{runOneLiner(run)}</p>
                  <TrackerRow
                    runId={run.run_id}
                    states={runTrackerStates(run)}
                    replayBadge={badge}
                  />
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <Sheet
        open={openRun !== null}
        onOpenChange={(open) => {
          if (!open) setOpenRunId(null);
        }}
      >
        <SheetContent data-testid="run-preview-sheet">
          {openRun !== null && (
            <>
              <SheetHeader>
                <SheetTitle>{openRun.run_id}</SheetTitle>
                <SheetDescription>
                  {/* Reader-first (Task 5): the config hash demotes to the
                   * Evidence sources tab — the sheet preview is the
                   * config-hash disclosure/link (SPEC-UIUX §9). */}
                  {openRun.scheduled_at} · {openRun.mode}
                </SheetDescription>
              </SheetHeader>
              <Tabs defaultValue="steps" className="px-4">
                <TabsList>
                  <TabsTrigger value="steps">Steps</TabsTrigger>
                  <TabsTrigger value="sources">Evidence sources</TabsTrigger>
                </TabsList>
                <TabsContent value="steps" data-testid="preview-steps">
                  <Accordion type="single" collapsible>
                    {runTrackerStates(openRun).map((state) => (
                      <AccordionItem key={state.dim} value={state.dim}>
                        <AccordionTrigger>{state.dim}</AccordionTrigger>
                        <AccordionContent>
                          <span className="font-mono text-2xs text-content-muted">
                            {tokenLabel(state.token)}
                          </span>
                        </AccordionContent>
                      </AccordionItem>
                    ))}
                  </Accordion>
                </TabsContent>
                <TabsContent value="sources" data-testid="preview-sources">
                  <div className="flex flex-col gap-2 py-2">
                    <p className="font-mono text-2xs text-content-muted">
                      graph: {openRun.graph_hash === null ? 'unpublished' : openRun.graph_hash.slice(0, 8)}
                    </p>
                    <Separator />
                    <p className="font-mono text-2xs text-content-muted">
                      note: {openRun.note_hash === null ? 'unpublished' : openRun.note_hash.slice(0, 8)}
                    </p>
                    <Separator />
                    <p className="font-mono text-2xs text-content-muted">
                      config: {openRun.config_hash.slice(0, 8)}
                    </p>
                    <Separator />
                    <p className="font-mono text-2xs text-content-muted">delivery: {tokenLabel(openRun.delivery_status)}</p>
                  </div>
                </TabsContent>
              </Tabs>
              <div className="px-4 pb-4">
                <Button asChild variant="outline" size="sm" data-testid="preview-permalink">
                  <a href={`/runs/${openRun.run_id}/`}>Open permalink</a>
                </Button>
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}

export default RunsIndexIsland;

/* TrackerRow (Task 54; SPEC-UIUX §5 island register): one Tremor-style
 * Tracker strip per run — one block per published dimension, HoverCard
 * inverted-chrome tooltips carrying the state name + published token. No
 * per-stage blocks, no per-step score deltas (the §14 amendment is not
 * planned); there are no delta badges — the index projection publishes no
 * pair to delta against, only the replay mode framing badge. */

import { Badge } from '../ui/badge';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../ui/hover-card';

import { tokenLabel, type TrackerState } from './data';

const TOKEN_BG: Record<string, string> = {
  RUNNING: 'bg-info-emphasis-bg',
  SUCCEEDED: 'bg-success-emphasis-bg',
  FAILED: 'bg-error-strong-bg',
  SENT: 'bg-success-emphasis-bg',
  PENDING: 'bg-info-muted-bg',
  NOT_SENT: 'bg-info-muted-bg',
  LLM_ACCEPTED: 'bg-success-emphasis-bg',
  LLM_REJECTED: 'bg-error-strong-bg',
  FALLBACK: 'bg-info-muted-bg',
};

export interface TrackerRowProps {
  runId: string;
  states: TrackerState[];
  replayBadge: { label: string } | null;
}

export function TrackerRow({ runId, states, replayBadge }: TrackerRowProps) {
  return (
    <div className="flex items-center gap-2" data-testid="tracker-row" data-run-id={runId}>
      <code className="font-mono text-2xs text-content-muted" data-testid="tracker-run-id">
        {runId}
      </code>
      {replayBadge !== null && (
        <Badge variant="replay" data-testid="tracker-replay-badge">
          {replayBadge.label}
        </Badge>
      )}
      <div className="flex flex-1 items-center gap-1" data-testid="tracker-strip">
        {states.map((state) => (
          <HoverCard key={state.dim} openDelay={100} closeDelay={50}>
            <HoverCardTrigger asChild>
              <button
                type="button"
                aria-label={`${state.dim}: ${tokenLabel(state.token)}`}
                data-testid="tracker-block"
                data-dim={state.dim}
                data-token={state.token}
                className={`h-1.5 flex-1 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-border-emphasis ${TOKEN_BG[state.token] ?? 'bg-bg-emphasis'}`}
              />
            </HoverCardTrigger>
            <HoverCardContent className="w-auto" data-testid="tracker-tooltip">
              <p className="font-mono text-2xs">
                <span className="text-content-muted">{state.dim}</span>{' '}
                <span data-testid="tracker-tooltip-token">{tokenLabel(state.token)}</span>
              </p>
            </HoverCardContent>
          </HoverCard>
        ))}
      </div>
    </div>
  );
}

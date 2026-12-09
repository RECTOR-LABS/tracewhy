/**
 * Layer-1 scan helpers (reader-first plan, Task 4): what a run view shows
 * before any click. `layer1VisibleText` approximates the browser's visible
 * text over the plan's layer-1 exclusion scope of record — `<title>`,
 * `title`/`aria-label` attributes, tooltip elements and the honesty banners
 * (`REPLAY`, `DEMO SCHEDULE`) are excluded, and every `<details>` subtree is
 * layer 2 (open or closed). `ENUM_TOKENS` is the union of every exported
 * entity enum in `src/lib/entities.ts` plus `TERMINAL_FAILURES` — the code
 * strings that must never render in layer-1 visible text (enum codes live
 * only inside disclosures or title text; the unexported lowercase
 * profile/profile-literal enums are not part of the code-string surface).
 */

import { TERMINAL_FAILURES } from '../../src/components/evidence/status';
import {
  CoverageState,
  DeliveryStatus,
  EventClass,
  HypothesisType,
  MissingDataCode,
  NarrationStatus,
  ObservationClass,
  RetryDisposition,
  RunLifecycle,
  RunMode,
  RunStage,
  SufficiencyVerdict,
  TerminalFailure,
  TimeRelation,
} from '../../src/lib/entities';

/** Every exported z.enum union of the entity module (SPEC-BE §6/§12). */
const ENTITY_ENUMS = [
  RunLifecycle,
  TerminalFailure,
  RetryDisposition,
  NarrationStatus,
  SufficiencyVerdict,
  RunStage,
  DeliveryStatus,
  CoverageState,
  TimeRelation,
  MissingDataCode,
  ObservationClass,
  EventClass,
  HypothesisType,
  RunMode,
] as const;

/** Enum code strings that must never appear in layer-1 visible text. */
export const ENUM_TOKENS: string[] = [
  ...new Set(ENTITY_ENUMS.flatMap((schema) => [...schema.options])),
  ...TERMINAL_FAILURES,
];

/**
 * Visible text of `html` at layer 1, over the exclusion scope of record:
 * drops `<title>`, script/style bodies, every `<details>` subtree, elements
 * with `role="tooltip"` and elements whose `data-testid` starts with
 * `banner-`, then strips all tags and attributes. Removal stops at the
 * element's first closing tag, so malformed nesting can only leave extra
 * text visible (scan failures stay loud, never silently suppressed).
 */
export function layer1VisibleText(html: string): string {
  return html
    .replace(/<title\b[^>]*>[\s\S]*?<\/title\s*>/gi, '')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<details\b[^>]*>[\s\S]*?<\/details\s*>/gi, '')
    .replace(
      /<[a-z][a-z0-9-]*\b[^>]*\brole=["']tooltip["'][^>]*>[\s\S]*?<\/[a-z][a-z0-9-]*>/gi,
      '',
    )
    .replace(
      /<([a-z][a-z0-9-]*)\b[^>]*\bdata-testid=["']banner-[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi,
      '',
    )
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * @aether/plugins — AETHER Layer 3: the three self-evolving core plugins.
 *
 * - `bio-memory`          — context compaction + sleep consolidation
 * - `world-sim`           — copy-on-write shadow verification of every effect
 * - `provenance-ontology` — WH-graph capture, compilation and time travel
 *
 * The composition root in `@aether/runtime` requires this module through the
 * structural contract in `packages/runtime/src/contracts.ts`; the pinned
 * surface is `createCorePlugins`, `createProvenanceService` and
 * `runSleepConsolidation`.
 */

import type { AetherPlugin } from '@aether/plugin-sdk';
import { createBioMemoryPlugin } from './bio-memory';
import { createProvenancePlugin } from './provenance';
import { createWorldSimPlugin } from './world-sim';

export { createBioMemoryPlugin, runSleepConsolidation } from './bio-memory';
export { createWorldSimPlugin, evaluateCompactionCandidate, evaluateHeuristicCandidate } from './world-sim';
export {
  compactMessages,
  compactToolResult,
  estimateTokensOf,
  isBoundedRule,
  boundFixture,
  MIN_KEEP_LINES,
  type CompactionFixture,
  type CompactionRule,
} from './compaction';
export { createProvenancePlugin, createProvenanceService } from './provenance';
export { extractChangedSymbols } from './diff-symbols';

/** The three self-evolving core plugins, in load order. */
export function createCorePlugins(): AetherPlugin[] {
  return [createBioMemoryPlugin(), createWorldSimPlugin(), createProvenancePlugin()];
}

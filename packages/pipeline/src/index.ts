// Public API of @kawal/pipeline. Export only what other packages need; everything else stays internal.
export { runScan } from './scan.ts';
export type {
  AnalyzerCallGraph,
  AnalyzerContext,
  AnalyzerOutput,
  FileOwner,
  RepositoryMap,
  ScanAnalyzer,
  ScanDelta,
  ScanInput,
} from './scan.ts';
export { buildStructure } from './structure.ts';
export { PACK_FORMAT, PACK_MAX_BYTES, StructurePack } from './structure-pack.ts';
export type { StructureFacts, StructureInput, StructureStore } from './structure.ts';

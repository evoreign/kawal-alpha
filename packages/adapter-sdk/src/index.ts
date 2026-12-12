// Public API of @kawal/adapter-sdk. Export only what other packages need; everything else stays internal.
export { claimedTier, isProtocolCompatible, PROTOCOL_VERSION } from './adapter.ts';
export type {
  CallGraph,
  CallGraphProvider,
  CoverageTier,
  EntryPoint,
  ExternalCall,
  DependencyProvider,
  FrameworkProvider,
  FunctionFact,
  LanguageAdapter,
  RepoReader,
  RepoView,
  ResolvedDependency,
  Route,
  VersionOrder,
} from './adapter.ts';
export { traceDependencies } from './dependency-paths.ts';
export type { DependencyEdges, DependencyTrace } from './dependency-paths.ts';
export { checkConformance } from './conformance.ts';
export type { ConformanceFixture, ConformanceIssue, ConformanceSample } from './conformance.ts';
export { formatSymbolId, parseSymbolId } from './symbol-id.ts';
export type { SymbolIdParts } from './symbol-id.ts';
export { encodeMessage, MAX_MESSAGE_BYTES, MessageDecoder } from './framing.ts';
export { RPC_ERROR, serveAdapter } from './serve.ts';
export type { MessageIo } from './serve.ts';
export { STRUCTURE_FORMAT, structureOfFile } from './structure-cache.ts';
export type { FileSet, StructureCache } from './structure-cache.ts';

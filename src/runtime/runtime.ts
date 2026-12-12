// Runtime adapters, split by transport; this is the public surface.

export { FakeRuntime } from "#src/runtime/runtime/fake.ts";
export { materializeManifest } from "#src/runtime/runtime/manifest.ts";
export { missingRuntime } from "#src/runtime/runtime/missing.ts";
export type {
  ModelTarget,
  PermissionDecision,
  PromptOptions,
  RunHandle,
  RuntimeAdapter,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  TrackedRun,
  WorkspaceManifest,
  WorkspaceRef,
} from "#src/runtime/runtime/types.ts";

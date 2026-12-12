export {
  getSession,
  listSessions,
  markSessionAttached,
  markSessionDetached,
  setSessionMode,
  upsertSession,
} from "#src/capabilities/sessions/adapters/session-repository.ts";
export {
  type AttachmentResult,
  attachSession,
  classifyRequest,
  detachSession,
  ensureSession,
  promote,
  registerWorkspace,
  requestAttachment,
  type SessionAttachmentHost,
  setMode,
} from "#src/capabilities/sessions/application/attachment.ts";
export {
  type HealthProbeHost,
  noteRuntimeWorks,
  probeRuntimeHealth,
} from "#src/capabilities/sessions/application/health-probe.ts";
export {
  type RematerializeHost,
  rematerializeLostSessions,
} from "#src/capabilities/sessions/application/rematerialize.ts";
export type { SessionMode, SessionRow } from "#src/capabilities/sessions/domain/session.ts";

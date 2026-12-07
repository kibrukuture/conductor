export {
  getSession,
  listSessions,
  markSessionAttached,
  markSessionDetached,
  setSessionMode,
  upsertSession,
} from "./adapters/session-repository";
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
} from "./application/attachment";
export { type RematerializeHost, rematerializeLostSessions } from "./application/rematerialize";
export type { SessionMode, SessionRow } from "./domain/session";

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
  mintPairingCode,
  SessionAuth,
  type SessionAuthHost,
  type T3LoginInput,
  type T3LoginResult,
} from "#src/capabilities/sessions/application/auth.ts";
export { type HealthProbeHost, probeRuntimeHealth } from "#src/capabilities/sessions/application/health-probe.ts";
export {
  type RematerializeHost,
  recoverSeat,
  rematerializeLostSessions,
  SEAT_RESTART_LIMIT,
  SEAT_RESTART_WINDOW_MS,
  type SeatRecoveryHost,
  type SeatRecoveryResult,
} from "#src/capabilities/sessions/application/rematerialize.ts";
export {
  type ActivateSeatInput,
  activateSeat,
  allocateSeat,
  type BindSeatToPlanInput,
  bindSeatToPlan,
  type CreateSeatInput,
  createSeat,
  getActiveSeatForPlan,
  getSeat,
  listActiveSeats,
  releasePlanSeat,
  releaseSeat,
  type SeatHost,
} from "#src/capabilities/sessions/application/seat.ts";
export type { Seat, SeatStatus } from "#src/capabilities/sessions/domain/seat.ts";
export type { SessionMode, SessionRow } from "#src/capabilities/sessions/domain/session.ts";

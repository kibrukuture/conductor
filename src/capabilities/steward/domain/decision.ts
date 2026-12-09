export type StewardAction =
  | "handoff"
  | "waiting"
  | "landed"
  | "abandoned"
  | "finish_gap"
  | "pool_empty"
  | "multiple_active"
  | "waiting_for_capacity"
  | "awaiting_approval"
  | "refused"
  | "circuit_open"
  | "paused"
  | "stalled";

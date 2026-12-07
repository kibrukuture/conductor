import type { Database } from "bun:sqlite";
import type { SoundPlayer } from "../../../telemetry/sound";

/** What the completion chimes read. */
export interface SoundHost {
  readonly db: Database;
  readonly sound: SoundPlayer;
}

export function playSounds(host: SoundHost, since: number): void {
  const ended = host.db
    .query("SELECT COUNT(*) AS n FROM runs WHERE ended_at >= ? AND status IN ('succeeded','failed','cancelled')")
    .get(since) as { n: number };
  if (ended.n > 0) host.sound.play("turn");
  const finished = host.db
    .query("SELECT COUNT(*) AS n FROM plans WHERE updated_at >= ? AND status IN ('done','blocked','cancelled')")
    .get(since) as { n: number };
  if (finished.n > 0) host.sound.play("plan");
}

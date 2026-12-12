import type { Database } from "bun:sqlite";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";
import type { SoundPlayer } from "#src/telemetry/sound.ts";

/** What the completion chimes read. */
export interface SoundHost {
  readonly db: Database;
  readonly sound: SoundPlayer;
}

export function playSounds(host: SoundHost, since: number): void {
  const ended = mustExist(
    checkedRow(
      countRowSchema,
      host.db
        .query("SELECT COUNT(*) AS n FROM runs WHERE ended_at >= ? AND status IN ('succeeded','failed','cancelled')")
        .get(since),
    ),
    "row",
  );
  if (ended.n > 0) host.sound.play("turn");
  const finished = mustExist(
    checkedRow(
      countRowSchema,
      host.db
        .query("SELECT COUNT(*) AS n FROM plans WHERE updated_at >= ? AND status IN ('done','blocked','cancelled')")
        .get(since),
    ),
    "row",
  );
  if (finished.n > 0) host.sound.play("plan");
}

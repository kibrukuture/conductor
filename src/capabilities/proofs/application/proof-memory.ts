import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { AnswerMemory } from "#src/capabilities/proofs/application/judge-proof.ts";
import { parseJson } from "#src/shared/core.ts";
import { stateHome } from "#src/shared/state-dir.ts";

const judgedSchema = z.object({
  state: z.enum(["holds", "broken", "cant-tell"]),
  why: z.string(),
  isUnsteady: z.boolean(),
  held: z.array(z.boolean()),
  answers: z.array(z.unknown()),
});
const rowSchema = z.object({ judged: z.string() });
const KEPT_ANSWERS = 20_000;

/** Makes a second look fast. What leaves the computer is asked anew, because whoever works here could write here too. */
export function openAnswerMemory(): AnswerMemory & { close(): void } {
  const folder = stateHome();
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const db = new Database(join(folder, "proof-answers.db"), { create: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec("CREATE TABLE IF NOT EXISTS answers (key TEXT PRIMARY KEY, judged TEXT NOT NULL) WITHOUT ROWID");
  return {
    read: (key) => {
      const row = rowSchema.safeParse(db.query("SELECT judged FROM answers WHERE key = ?").get(key));
      const judged = row.success ? judgedSchema.safeParse(parseJson(row.data.judged)) : null;
      return judged?.success ? judged.data : null;
    },
    write: (key, judged) => {
      db.query("INSERT OR REPLACE INTO answers (key, judged) VALUES (?, ?)").run(key, JSON.stringify(judged));
    },
    close: () => {
      const { n } = z.object({ n: z.number() }).parse(db.query("SELECT COUNT(*) AS n FROM answers").get());
      if (n > KEPT_ANSWERS) db.exec("DELETE FROM answers");
      db.close();
    },
  };
}

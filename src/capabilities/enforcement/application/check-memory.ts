import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";

/**
 * What was found in a file, kept under a key made of everything the answer
 * depends on: the rules, the settings, the file, and every file it reaches
 * through imports. If one letter of that changes, the key is another one and
 * the file is judged again.
 *
 * It makes a second look fast. It never decides a merge: whoever can write to
 * the owner's folders could write here too, so a full check does not ask it.
 */
export interface CheckMemory {
  read(key: string): readonly CheckDiagnostic[] | null;
  write(key: string, findings: readonly CheckDiagnostic[]): void;
  close(): void;
}

const findingSchema = z.object({
  ruleId: z.string(),
  file: z.string(),
  line: z.number(),
  column: z.number(),
  message: z.string(),
  fixRecipe: z.string(),
});
const rowSchema = z.object({ findings: z.string() });
const KEPT_ENTRIES = 200_000;

/** The memory at this path, or null when it cannot be opened: then everything is judged, which is only slower. */
export function openCheckMemory(path: string): CheckMemory | null {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    return memoryIn(new Database(path, { create: true }));
  } catch {
    return null;
  }
}

function memoryIn(db: Database): CheckMemory {
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; PRAGMA busy_timeout = 5000;");
  db.exec("CREATE TABLE IF NOT EXISTS findings (key TEXT PRIMARY KEY, findings TEXT NOT NULL) WITHOUT ROWID");
  const readQuery = db.query("SELECT findings FROM findings WHERE key = ?");
  const writeQuery = db.query("INSERT OR REPLACE INTO findings (key, findings) VALUES (?, ?)");
  return {
    read: (key) => {
      const row = rowSchema.safeParse(readQuery.get(key));
      return row.success ? z.array(findingSchema).parse(JSON.parse(row.data.findings)) : null;
    },
    write: (key, findings) => void writeQuery.run(key, JSON.stringify(findings)),
    close: () => {
      const count = z.object({ n: z.number() }).parse(db.query("SELECT COUNT(*) AS n FROM findings").get()).n;
      if (count > KEPT_ENTRIES) db.exec("DELETE FROM findings");
      db.close();
    },
  };
}

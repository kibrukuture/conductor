import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type CheckDiagnostic, readWorkFiles } from "#src/capabilities/enforcement/index.ts";
import { parseJson } from "#src/shared/core.ts";
import { stateHome, workspaceKey } from "#src/shared/state-dir.ts";

/** What a running `conduct watch` knows, for anyone who asks while it runs. */
const liveStateSchema = z.object({
  pid: z.number(),
  /** The state of the folder these findings are about. */
  stamp: z.string(),
  findings: z.array(
    z.object({
      ruleId: z.string(),
      file: z.string(),
      line: z.number(),
      column: z.number(),
      message: z.string(),
      fixRecipe: z.string(),
      code: z.string().exactOptional(),
    }),
  ),
});

function statePath(root: string): string {
  return join(stateHome(), "live", `${workspaceKey(root)}.json`);
}

/** Changes whenever any file of the project does. */
export function folderStamp(root: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  for (const file of readWorkFiles(root)?.files ?? []) {
    const stats = statSync(join(root, file), { throwIfNoEntry: false });
    hasher.update(`${file}:${stats?.mtimeMs}:${stats?.size}\n`);
  }
  return hasher.digest("hex");
}

export function writeLiveState(root: string, stamp: string, findings: readonly CheckDiagnostic[]): void {
  const path = statePath(root);
  mkdirSync(join(stateHome(), "live"), { recursive: true, mode: 0o700 });
  // Written beside it and moved over it, so nobody ever reads half of it.
  writeFileSync(`${path}.new`, JSON.stringify({ pid: process.pid, stamp, findings }), { mode: 0o600 });
  renameSync(`${path}.new`, path);
}

export function clearLiveState(root: string): void {
  rmSync(statePath(root), { force: true });
}

/** The findings of a watcher that has seen the folder exactly as it is now, or null. */
export function readLiveFindings(root: string): readonly CheckDiagnostic[] | null {
  const path = statePath(root);
  if (!existsSync(path)) return null;
  const state = liveStateSchema.safeParse(parseJson(readFileSync(path, "utf8")));
  return state.success && state.data.stamp === folderStamp(root) ? state.data.findings : null;
}

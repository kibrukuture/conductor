import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/index.ts";
import { parseJson } from "#src/shared/core.ts";
import { stateHome, workspaceKey } from "#src/shared/state-dir.ts";

/** An agent that was sent back this often without mending anything will not do it the next time either. */
const MAX_IDLE_ROUNDS = 3;

const turnSchema = z.object({ findingKeys: z.array(z.string()), idleRounds: z.number() });

export interface AgentTurn {
  /** How many findings of the last time are gone now. */
  readonly mendedCount: number;
  /** It has stopped getting anywhere, so holding it longer helps nobody. */
  readonly isStuck: boolean;
}

/**
 * Compares with the last time this agent wanted to stop in the same turn. It goes
 * on as long as it mends something, however often that is.
 */
export function recordTurn(
  session: { readonly id: string; readonly isAgain: boolean },
  findings: readonly CheckDiagnostic[],
): AgentTurn {
  const folder = join(stateHome(), "agents");
  const path = join(folder, `${workspaceKey(session.id)}.json`);
  const last = session.isAgain && existsSync(path) ? turnSchema.safeParse(parseJson(readFileSync(path, "utf8"))) : null;
  const findingKeys = findings.map(({ ruleId, file, message }) => `${ruleId} ${file} ${message}`);
  const present = new Set(findingKeys);
  const mendedCount = last?.success ? last.data.findingKeys.filter((key) => !present.has(key)).length : 0;
  const idleRounds = last?.success && mendedCount === 0 ? last.data.idleRounds + 1 : 0;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ findingKeys, idleRounds }), { mode: 0o600 });
  return { mendedCount, isStuck: idleRounds >= MAX_IDLE_ROUNDS };
}

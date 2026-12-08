import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ModelRole } from "#src/capabilities/models/index.ts";
import { loadConfig } from "#src/shared/config.ts";
import { ConductorError } from "#src/shared/core.ts";

/**
 * The model a role runs, read from conductor.json rather than hard-coded in a
 * script. An explicit path wins, then the project config, then the defaults.
 */
export function configuredModel(role: ModelRole, explicitPath?: string): string {
  const local = join(process.cwd(), "conductor.json");
  const path = explicitPath ?? (existsSync(local) ? local : undefined);
  const config = loadConfig(path, process.env);
  const entry = config.models.roles[role][0];
  const model = typeof entry === "string" ? entry : entry?.model;
  if (!model) {
    throw new ConductorError(
      "invalid_input",
      `no model configured for role ${role}; set models.roles.${role} in conductor.json`,
    );
  }
  return model;
}

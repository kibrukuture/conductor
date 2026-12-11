import { resolveConfig } from "#src/app/config-source.ts";
import type { ModelRole } from "#src/capabilities/models/index.ts";
import { ConductorError } from "#src/shared/core.ts";

/**
 * The model a role runs, read from Conductor's config rather than hard-coded
 * in a script. An explicit path wins, then the workspace's config in the state
 * folder, then the defaults. A conductor.json in the project is never read.
 */
export function configuredModel(role: ModelRole, explicitPath?: string): string {
  const { config } = resolveConfig({ explicitPath, cwd: process.cwd(), env: process.env });
  const entry = config.models.roles[role][0];
  const model = typeof entry === "string" ? entry : entry?.model;
  if (!model) {
    throw new ConductorError(
      "invalid_input",
      `no model configured for role ${role}; set it with: conductor models set ${role} <model>`,
    );
  }
  return model;
}

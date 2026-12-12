import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { projectFolder } from "#src/app/project-folder.ts";
import { type ConductorConfig, loadConfig } from "#src/shared/config.ts";
import { assertOutsideWorkspace, stateHome } from "#src/shared/state-dir.ts";

/**
 * The owner's choices (which agent and model to run, tokens): one file Conductor
 * writes through its own commands, in its state folder, never in a project.
 * Nobody edits it by hand and no project can supply it; Conductor's rules are
 * built in, not configured.
 */
export function ownerSettingsPath(env: Record<string, string | undefined> = process.env): string {
  const homeDir = stateHome(env);
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const path = join(homeDir, "settings.json");
  if (!existsSync(path)) writeFileSync(path, "{}\n", { mode: 0o600 });
  return path;
}

export interface ConfigSource {
  readonly config: ConductorConfig;
  /** The file Conductor read, and where model and budget changes are saved. */
  readonly configPath: string;
  readonly workspaceRoot: string;
  /** A conductor.json in the project. It is never read; it is only reported. */
  readonly ignoredProjectConfig: string | null;
}

/**
 * Conductor's config comes from Conductor, never from the project it drives:
 * the built-in defaults, then the owner's settings (Conductor's own file, or an
 * explicit `--config` outside the project), then the owner's CONDUCTOR_*
 * environment. A conductor.json in the project is ignored.
 */
export function resolveConfig(input: {
  readonly explicitPath?: string | undefined;
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
}): ConfigSource {
  if (input.explicitPath) {
    const configPath = resolve(input.cwd, input.explicitPath);
    const config = loadConfig(configPath, input.env);
    const workspaceRoot = resolve(input.cwd, config.workspaceRoot ?? ".");
    assertOutsideWorkspace(workspaceRoot, configPath, "Conductor's config");
    return { config, configPath, workspaceRoot, ignoredProjectConfig: projectConfigOf(workspaceRoot) };
  }
  const chosenRoot = input.env["CONDUCTOR_WORKSPACE"];
  const workspaceRoot = chosenRoot ? resolve(input.cwd, chosenRoot) : projectFolder(input.cwd, input.env);
  const configPath = ownerSettingsPath(input.env);
  assertOutsideWorkspace(workspaceRoot, configPath, "Conductor's settings");
  const config = { ...loadConfig(configPath, input.env), workspaceRoot };
  return { config, configPath, workspaceRoot, ignoredProjectConfig: projectConfigOf(workspaceRoot) };
}

function projectConfigOf(root: string): string | null {
  const path = join(root, "conductor.json");
  return existsSync(path) ? path : null;
}

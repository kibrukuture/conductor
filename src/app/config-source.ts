import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type ConductorConfig, loadConfig } from "#src/shared/config.ts";
import { ConductorError, isRecord } from "#src/shared/core.ts";
import { assertOutsideWorkspace, workspaceStateDir } from "#src/shared/state-dir.ts";

/**
 * Where Conductor's config for a workspace lives: in its state folder, never in
 * the project. The agent working in the project cannot read or edit it.
 */
export function workspaceConfigPath(root: string, env: Record<string, string | undefined> = process.env): string {
  return join(workspaceStateDir(root, env), "config.json");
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
 * the defaults, then the owner's file (an explicit `--config` outside the
 * project, or the workspace's file in the state folder), then the owner's
 * CONDUCTOR_* environment. A conductor.json in the project is ignored.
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
  const workspaceRoot = resolve(input.cwd, input.env["CONDUCTOR_WORKSPACE"] ?? ".");
  const configPath = workspaceConfigPath(workspaceRoot, input.env);
  // Created empty, so model and budget changes always have a file to land in.
  if (!existsSync(configPath)) writeFileSync(configPath, "{}\n", { mode: 0o600 });
  const config = { ...loadConfig(configPath, input.env), workspaceRoot };
  return { config, configPath, workspaceRoot, ignoredProjectConfig: projectConfigOf(workspaceRoot) };
}

function projectConfigOf(root: string): string | null {
  const path = join(root, "conductor.json");
  return existsSync(path) ? path : null;
}

/**
 * The owner copies a config file into Conductor's state folder. This is the
 * only way settings from a file enter Conductor: an explicit owner action,
 * never a file Conductor happens to find in the project.
 */
export function importConfig(sourcePath: string, configPath: string): { readonly sha256: string } {
  let raw: string;
  try {
    raw = readFileSync(sourcePath, "utf8");
  } catch {
    throw new ConductorError("invalid_input", `config file not found: ${sourcePath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConductorError("invalid_input", `${sourcePath} is not valid JSON`);
  }
  if (!isRecord(parsed)) throw new ConductorError("invalid_input", `${sourcePath} is not a JSON object`);
  const text = `${JSON.stringify(parsed, null, 2)}\n`;
  const draft = `${configPath}.importing`;
  writeFileSync(draft, text, { mode: 0o600 });
  renameSync(draft, configPath);
  return { sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex") };
}

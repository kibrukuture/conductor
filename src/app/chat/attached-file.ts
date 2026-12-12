import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import type { OwnerFile } from "#src/engine/domain/task-files.ts";
import { ConductorError } from "#src/shared/core.ts";
import { workspaceStateDir } from "#src/shared/state-dir.ts";

const MAX_BYTES = 20 * 1024 * 1024;
const IMAGE_SUFFIXES = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

export function isImageFile(file: Pick<OwnerFile, "name">): boolean {
  return IMAGE_SUFFIXES.has(extname(file.name).toLowerCase());
}

/**
 * Keeps the owner's file in Conductor's own state folder, named by its content.
 * The original may move or change; what the agent gets is what was handed over.
 */
export function keepOwnerFile(projectPath: string, path: string, name = basename(path)): OwnerFile {
  const stats = statSync(path);
  if (!stats.isFile()) throw new ConductorError("invalid_input", `${name} is not a file`);
  if (stats.size > MAX_BYTES) throw new ConductorError("invalid_input", `${name} is larger than 20 MB`);
  const digest = new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
  const dir = join(workspaceStateDir(projectPath), "files");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keptPath = join(dir, `${digest}${extname(path).toLowerCase()}`);
  if (!existsSync(keptPath)) copyFileSync(path, keptPath);
  return { name, path: keptPath, bytes: stats.size };
}

/** A long paste becomes a file, so the message stays readable and the agent still gets every line. */
export function keepPastedText(projectPath: string, text: string, number: number): OwnerFile {
  const dir = join(workspaceStateDir(projectPath), "files");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `paste-${process.pid}.txt`);
  try {
    writeFileSync(path, text, { mode: 0o600 });
    return keepOwnerFile(projectPath, path, `pasted-${number}.txt`);
  } finally {
    rmSync(path, { force: true });
  }
}

/**
 * The files named by a paste, or null when it is text. Dropping files on a
 * terminal pastes their paths, quoted or with escaped spaces.
 */
export function droppedPaths(text: string, cwd: string): string[] | null {
  const words = text.trim().match(/'[^']*'|"[^"]*"|(?:\\.|[^\s\\])+/g);
  if (!words || words.length === 0) return null;
  const paths = words.map((word) => {
    const isQuoted = /^(['"]).*\1$/.test(word);
    const plainPath = isQuoted ? word.slice(1, -1) : word.replace(/\\(.)/g, "$1");
    return resolve(cwd, plainPath.replace(/^file:\/\//, "").replace(/^~(?=\/)/, homedir()));
  });
  const isAbsolute = words.every((word) => /^['"]?(?:\/|~\/|file:\/\/)/.test(word));
  return isAbsolute && paths.every((path) => existsSync(path) && statSync(path).isFile()) ? paths : null;
}

/** The picture in the clipboard as a kept file, or null when there is none. */
export function keepClipboardImage(projectPath: string): OwnerFile | null {
  const dir = join(workspaceStateDir(projectPath), "files");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `clipboard-${process.pid}.png`);
  const args = clipboardArgs(path);
  if (!args) return null;
  try {
    const run = Bun.spawnSync([...args], { stdout: "ignore", stderr: "ignore", timeout: 5_000 });
    if (run.exitCode !== 0 || !existsSync(path) || statSync(path).size === 0) return null;
    return keepOwnerFile(projectPath, path, "picture.png");
  } finally {
    rmSync(path, { force: true });
  }
}

function clipboardArgs(path: string): readonly string[] | null {
  if (process.platform === "darwin") {
    // The path goes in as an argument, never into the script's text.
    const script = [
      "on run argv",
      "set picture to the clipboard as «class PNGf»",
      "set target to open for access POSIX file (entry 1 of argv) with write permission",
      "write picture to target",
      "close access target",
      "end run",
    ];
    return ["/usr/bin/osascript", ...script.flatMap((line) => ["-e", line]), path];
  }
  const command = process.env["WAYLAND_DISPLAY"]
    ? 'wl-paste --type image/png > "$1"'
    : 'xclip -selection clipboard -t image/png -o > "$1"';
  return process.platform === "linux" ? ["sh", "-c", command, "sh", path] : null;
}

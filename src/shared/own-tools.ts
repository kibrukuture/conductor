import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { ConductorError } from "#src/shared/core.ts";
import { stateHome } from "#src/shared/state-dir.ts";

/**
 * A Conductor that is one file carries the programs it needs inside itself: the
 * compiler, the formatter and their files. An operating system can only start a
 * program that lies on the disk, so they are laid out once. There anybody could
 * change them, so each is compared with what this Conductor carries before use.
 */
const carriedFileSchema = z.object({
  path: z.string(),
  size: z.number(),
  hash: z.string(),
  isProgram: z.boolean(),
});
const carriedListSchema = z.array(carriedFileSchema);
export type CarriedFile = z.infer<typeof carriedFileSchema>;

export const TOOLS_LIST_NAME = "conductor-tools-list";
export const TOOLS_BYTES_NAME = "conductor-tools-bytes";

export function hashOf(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** The full name of a file inside this program; the build adds some letters to it. */
function carried(name: string): string | null {
  const names = Bun.embeddedFiles.map((file) => ("name" in file ? String(file.name) : ""));
  return names.find((carriedName) => carriedName.includes(name)) ?? null;
}

export function hasOwnTools(): boolean {
  return Bun.isStandaloneExecutable;
}

function readCarried(name: string): Uint8Array {
  const fileName = carried(name);
  if (!fileName) throw new ConductorError("internal", `this Conductor carries no ${name}`);
  return readFileSync(join(dirname(Bun.main), basename(fileName)));
}

function isWhole(folder: string, files: readonly CarriedFile[]): boolean {
  return files.every(({ path, size, hash }) => {
    const target = join(folder, path);
    if (!existsSync(target)) return false;
    const bytes = readFileSync(target);
    return bytes.length === size && hashOf(bytes) === hash;
  });
}

function layOut(folder: string, files: readonly CarriedFile[]): void {
  mkdirSync(dirname(folder), { recursive: true, mode: 0o700 });
  const fresh = mkdtempSync(`${folder}-`);
  const bytes = Bun.zstdDecompressSync(readCarried(TOOLS_BYTES_NAME));
  let offset = 0;
  for (const { path, size, isProgram } of files) {
    const target = join(fresh, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes.subarray(offset, offset + size));
    chmodSync(target, isProgram ? 0o500 : 0o400);
    offset += size;
  }
  rmSync(folder, { recursive: true, force: true });
  renameSync(fresh, folder);
}

/** The folder they lie in, put right first if anything there is not what it should be. */
export function ownToolsFolder(): string {
  const listBytes = readCarried(TOOLS_LIST_NAME);
  const files = carriedListSchema.parse(JSON.parse(new TextDecoder().decode(listBytes)));
  const folder = join(stateHome(), "tools", hashOf(listBytes).slice(0, 16));
  if (!isWhole(folder, files)) layOut(folder, files);
  return folder;
}

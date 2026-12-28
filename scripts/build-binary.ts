import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { filesToCarry } from "#src/capabilities/enforcement/application/program-files.ts";
import { gitText } from "#src/shared/git.ts";
import { type CarriedFile, hashOf, TOOLS_BYTES_NAME, TOOLS_LIST_NAME } from "#src/shared/own-tools.ts";

/** Makes Conductor one file for the machine this runs on: `bun scripts/build-binary.ts [folder]`. */
const ROOT = resolve(import.meta.dir, "..");
/** Reading them is all the check does with a package; the rest would only make the file larger. */
const NEEDED_FILE = /\.d\.[cm]?ts$|(?:^|\/)package\.json$|(?:^|\/)tsc(?:\.exe)?$/;

interface Tools {
  readonly list: readonly CarriedFile[];
  readonly bytes: Buffer;
}

function collectTools(): Tools {
  const list: CarriedFile[] = [];
  const parts: Buffer[] = [];
  for (const [place, source] of filesToCarry()) {
    const from = realpathSync(source);
    const isFolder = statSync(from).isDirectory();
    const files = isFolder
      ? readdirSync(from, { recursive: true, encoding: "utf8" })
          .map((file) => file.replaceAll("\\", "/"))
          .filter((file) => NEEDED_FILE.test(file) && statSync(join(from, file)).isFile())
          .toSorted()
      : [""];
    for (const file of files) {
      const bytes = readFileSync(join(from, file));
      const path = file ? `${place}/${file}` : place;
      const isProgram = /(?:^|\/)(?:tsc|biome)(?:\.exe)?$/.test(path);
      list.push({ path, size: bytes.length, hash: hashOf(bytes), isProgram });
      parts.push(bytes);
    }
  }
  return { list, bytes: Buffer.concat(parts) };
}

function commitOf(): string {
  const commit = gitText(ROOT, ["rev-parse", "HEAD"]);
  const isClean = gitText(ROOT, ["status", "--porcelain"]) === "";
  if (!commit) throw new Error("the build needs the git history, to say which Conductor this is");
  return isClean ? commit : `${commit}-changed`;
}

const outputFolder = resolve(process.argv[2] ?? join(ROOT, "dist"));
const buildFolder = mkdtempSync(join(tmpdir(), "conductor-build-"));
try {
  const { list, bytes } = collectTools();
  writeFileSync(join(buildFolder, `${TOOLS_LIST_NAME}.txt`), JSON.stringify(list));
  writeFileSync(join(buildFolder, `${TOOLS_BYTES_NAME}.bin`), Bun.zstdCompressSync(bytes, { level: 19 }));
  const entryPath = join(buildFolder, "conduct.ts");
  writeFileSync(
    entryPath,
    [
      `import list from "./${TOOLS_LIST_NAME}.txt" with { type: "file" };`,
      `import data from "./${TOOLS_BYTES_NAME}.bin" with { type: "file" };`,
      `import { main } from ${JSON.stringify(join(ROOT, "src/app/main.ts"))};`,
      "globalThis.conductorCarries = [list, data];",
      "process.exitCode = await main(process.argv.slice(2));",
      "",
    ].join("\n"),
  );
  mkdirSync(outputFolder, { recursive: true });
  const programPath = join(outputFolder, process.platform === "win32" ? "conduct.exe" : "conduct");
  const build = Bun.spawnSync(
    [
      process.execPath,
      "build",
      "--compile",
      "--minify-syntax",
      "--minify-whitespace",
      "--bytecode",
      "--format=esm",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--disallow-code-generation-from-strings=strict",
      `--define=process.env.CONDUCTOR_BUILD_COMMIT=${JSON.stringify(commitOf())}`,
      `--outfile=${programPath}`,
      entryPath,
    ],
    { cwd: ROOT, stdout: "inherit", stderr: "inherit" },
  );
  if (build.exitCode !== 0) throw new Error(`the build stopped with ${build.exitCode}`);
  const program = readFileSync(programPath);
  writeFileSync(join(outputFolder, "conduct.sha256"), `${hashOf(program)}\n`);
  console.log(`${programPath}: ${Math.round(program.length / 1e6)} MB, sha256 ${hashOf(program)}`);
} finally {
  rmSync(buildFolder, { recursive: true, force: true });
}

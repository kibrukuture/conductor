import { posix } from "node:path";
import { CHECK_RULES } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";
import { asRecord, parseJson } from "#src/shared/core.ts";
import { GIT } from "#src/shared/git.ts";

const SOURCE_FILE = /\.tsx?$/;
const TEST_FILE = /(?:^|\/)tests?\/|[._](?:test|spec)\.tsx?$/;
const PAGE = /(?:^|\/)index\.html$/;
/** What others load from a package. */
const LOADED_FIELDS = ["bin", "main", "module", "exports"] as const;
/** What stands before the program in a command. */
const RUNNER_WORD = /^(?:bunx?|run|x|-.*|\w+=.*)$/;
const START_SCRIPTS = ["start", "dev"] as const;

function gitText(root: string, args: readonly string[]): string | null {
  const run = Bun.spawnSync([...GIT, "-C", root, ...args], { stdout: "pipe", stderr: "ignore" });
  return run.exitCode === 0 ? run.stdout.toString() : null;
}

function filesAt(root: string, commit: string): string[] | null {
  const text = gitText(root, ["ls-tree", "-r", "--name-only", "-z", commit]);
  return text === null ? null : text.split("\0").filter(Boolean);
}

/** Every text in a field: `bin` and `exports` may be one path or a tree of them. */
function textsIn(field: unknown): string[] {
  if (typeof field === "string") return [field];
  return Object.values(asRecord(field) ?? {}).flatMap(textsIn);
}

/** Whether a path of a package.json means this file. `./routes/*.ts` stands for every file that starts the same way. */
function isNamedBy(text: string, packageDir: string, file: string): boolean {
  const [start = "", ...rest] = posix.join(packageDir, text).split("*");
  return rest.length > 0 ? file.startsWith(start) : file === start;
}

/** Whether others load this file from the package, so that what it exports is for them. */
export function isLoadedByOthers(packageText: string, packageDir: string, file: string): boolean {
  const fields = asRecord(parseJson(packageText));
  return LOADED_FIELDS.some((name) => textsIn(fields?.[name]).some((text) => isNamedBy(text, packageDir, file)));
}

/** Whether a package.json says how its code is started or loaded, with files or packages that are there. */
export function hasEntry(packageText: string, packageDir: string, sourceFiles: readonly string[]): boolean {
  const fields = asRecord(parseJson(packageText));
  if (!fields) return false;
  if (sourceFiles.some((file) => isLoadedByOthers(packageText, packageDir, file))) return true;
  const isSource = (text: string) => sourceFiles.some((file) => isNamedBy(text, packageDir, file));
  const packages = Object.keys({ ...asRecord(fields["dependencies"]), ...asRecord(fields["devDependencies"]) });
  const scripts = asRecord(fields["scripts"]);
  return START_SCRIPTS.some((name) => {
    const words = textsIn(scripts?.[name]).flatMap((command) => command.split(/\s+/));
    const program = words.find((word) => !RUNNER_WORD.test(word));
    return words.some(isSource) || (program !== undefined && packages.includes(program));
  });
}

function lacksEntry(root: string, commit: string, files: readonly string[]): boolean {
  const sourceFiles = files.filter((file) => SOURCE_FILE.test(file) && !TEST_FILE.test(file));
  if (sourceFiles.length === 0 || files.some((file) => PAGE.test(file))) return false;
  return !files
    .filter((file) => posix.basename(file) === "package.json")
    .some((file) => hasEntry(gitText(root, ["show", `${commit}:${file}`]) ?? "", posix.dirname(file), sourceFiles));
}

/**
 * Code that only its own tests can reach is of no use to the one who asked for
 * it. Null means the commit can be started or loaded, or that `base`, the
 * commit the work started from, already had code and no way in either.
 */
export function findMissingEntry(root: string, commit: string, base: string | null): CheckDiagnostic | null {
  const files = filesAt(root, commit);
  if (!files || !lacksEntry(root, commit, files)) return null;
  const baseFiles = base === null ? null : filesAt(root, base);
  if (base !== null && baseFiles && lacksEntry(root, base, baseFiles)) return null;
  const { id, message, fixRecipe } = CHECK_RULES.noEntry;
  return { ruleId: id, file: "package.json", line: 1, column: 1, message, fixRecipe };
}

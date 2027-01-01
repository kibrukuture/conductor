import { posix } from "node:path";
import type { ProjectFiles } from "#src/capabilities/proofs/application/project-files.ts";
import { readWishPages } from "#src/capabilities/proofs/application/wishes.ts";
import { isToolFile } from "#src/capabilities/proofs/domain/tool-files.ts";
import { AGENT_SETUP_FILES, isAgentSetup } from "#src/shared/agent-setup.ts";
import { GIT } from "#src/shared/git.ts";

const NOTE = /\.(?:md|mdx|markdown|txt|rst|adoc|org|docx?|rtf|odt|pages)$/i;
/** `STATUS`, `HANDOFF`: a word in capitals and no ending. */
const BARE_NAME = /^[A-Z][A-Z_-]{2,}$/;
/** What every project may hold, and what others look for by name. */
const KNOWN_NAME =
  /^(?:readme|wishes|changelog|contributing|security|code_of_conduct|license|licence|notice|copying|authors|codeowners|third[-_]party[-_]notices)(?:\.\w+)?$/i;
const DECISION = /(?:^|\/)decisions\/\d{4}-\d\d-\d\d-[\w-]+\.md$/;

/** Whether this is writing for people that could claim something nobody checks. */
function isLooseNote(path: string): boolean {
  const name = posix.basename(path);
  if (!NOTE.test(name) && !BARE_NAME.test(name)) return false;
  if (isAgentSetup(path) || AGENT_SETUP_FILES.includes(name.toLowerCase())) return false;
  return !KNOWN_NAME.test(name) && !DECISION.test(path) && !path.startsWith(".github/");
}

/** A page of a course, a prompt, a sample for a test: the program reads it, so it is no note. */
function isReadByCode({ root, commit }: ProjectFiles, path: string): boolean {
  const where = commit === null ? ["--untracked"] : [commit];
  const args = ["grep", "-q", "-F", "-e", posix.basename(path), ...where, "--", "*.ts", "*.tsx", "*.json"];
  return Bun.spawnSync([...GIT, "-C", root, ...args], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
}

/** Every note that could claim something nobody checks. The page of a wish says only what is wanted. */
export function looseNotes(project: ProjectFiles): string[] {
  const pages = readWishPages(project);
  return [...project.paths].filter(
    (path) => isLooseNote(path) && !pages.has(path) && !isToolFile(posix.basename(path), project.text(path) ?? ""),
  );
}

/** Notes that are new, or were written on. Old ones may lie there until somebody clears them away. */
export function newNotes(now: ProjectFiles, changed: ReadonlySet<string>): string[] {
  return looseNotes(now).filter((path) => changed.has(path) && !isReadByCode(now, path));
}

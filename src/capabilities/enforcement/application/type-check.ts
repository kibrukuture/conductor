import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Program, SourceFile } from "typescript-compiler";
import * as ts from "typescript-compiler";
import { anyLeaks, UNTYPED_IMPORT_CODE } from "#src/capabilities/enforcement/application/any-leaks.ts";
import type { AppBorders } from "#src/capabilities/enforcement/application/app-borders.ts";
import type { CheckMemory } from "#src/capabilities/enforcement/application/check-memory.ts";
import { importsByFile, reachOf } from "#src/capabilities/enforcement/application/file-reach.ts";
import { type CompilerError, findTypeErrors } from "#src/capabilities/enforcement/application/native-compiler.ts";
import { bunTypesPath } from "#src/capabilities/enforcement/application/program-files.ts";
import type { ProjectApp } from "#src/capabilities/enforcement/application/project-apps.ts";
import { scanProject } from "#src/capabilities/enforcement/application/project-scan.ts";
import { unusedExports } from "#src/capabilities/enforcement/application/spare-code.ts";
import { testsWithoutComparison } from "#src/capabilities/enforcement/application/test-comparisons.ts";
import { TEST_PATH } from "#src/capabilities/enforcement/application/trap-rules.ts";
import { typedTraps } from "#src/capabilities/enforcement/application/typed-traps.ts";
import { COMPILER_OPTIONS } from "#src/capabilities/enforcement/domain/compiler-options.ts";
import { CHECK_RULES, RULES_VERSION } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";

/** "Too complex to represent" is a limit of one compiler and no mistake in the code; the other one decides. */
const LIMIT_CODE = 2590;
const LIMIT_RULE = `${CHECK_RULES.typeError.id}-${LIMIT_CODE}`;

/** The types of Bun, from the project when it has them. A project is not refused for a package only the check needs. */
function bunTypesIn(root: string, folder: string): string {
  const places = [join(root, folder), root].map((path) => join(path, "node_modules", "@types", "bun"));
  return places.find((path) => existsSync(path)) ?? bunTypesPath();
}

/**
 * The target is type-checked with Conductor's compiler and Conductor's
 * settings. Nothing in its own tsconfig.json is read: a setting that only says
 * where things are can still hide a file or swap a type.
 */
function settingsOf(root: string, app: ProjectApp): Record<string, unknown> {
  return { ...COMPILER_OPTIONS, lib: app.libs, types: app.hasBun ? [bunTypesIn(root, app.folder)] : [] };
}

/**
 * What runs on a phone has no Bun, and its tests do. So the two are asked about
 * apart: a name that only the tests know is an error in what ships.
 */
function typeErrorsOf(root: string, app: ProjectApp): CompilerError[] {
  if (app.kind !== "phone" || !app.hasBun) return findTypeErrors(root, app.sourceFiles, settingsOf(root, app));
  const shipped = { ...app, hasBun: false, sourceFiles: app.sourceFiles.filter((file) => !TEST_PATH.test(file)) };
  const tests = { ...app, sourceFiles: app.sourceFiles.filter((file) => TEST_PATH.test(file)) };
  const groups = [shipped, tests].filter((group) => group.sourceFiles.length > 0);
  return groups.flatMap((group) => {
    const own = new Set(group.sourceFiles);
    return findTypeErrors(root, group.sourceFiles, settingsOf(root, group)).filter((error) => own.has(error.file));
  });
}

/** Hands out a file that was read before, or reads it. */
export type SourceReader = (path: string, read: () => SourceFile | undefined) => SourceFile | undefined;

/** The app as the compiler inside Conductor reads it; the rules that need types ask it. */
export function programOf(root: string, app: ProjectApp, sourceOf: SourceReader, previous?: Program): Program {
  const compilerConfig = ts.convertCompilerOptionsFromJson(settingsOf(root, app), root);
  const host = ts.createCompilerHost(compilerConfig.options, true);
  // Type roots and relative lookups resolve from the target, never from Conductor's cwd.
  host.getCurrentDirectory = () => root;
  const readSource = host.getSourceFile.bind(host);
  host.getSourceFile = (path, languageVersion) => sourceOf(path, () => readSource(path, languageVersion));
  return ts.createProgram({
    rootNames: app.sourceFiles.map((file) => join(root, file)),
    options: compilerConfig.options,
    host,
    ...(previous ? { oldProgram: previous } : {}),
  });
}

function toDiagnostic({ file, line, column, code, text }: CompilerError): CheckDiagnostic {
  const { id, fixRecipe } = CHECK_RULES.typeError;
  return { ruleId: `${id}-${code}`, file, line, column, message: text, fixRecipe };
}

/** Where the compiler inside Conductor also gives up at this limit. */
function limitsIn(program: Program, root: string, file: string): CheckDiagnostic[] {
  const source = program.getSourceFile(join(root, file));
  if (!source) return [];
  return program.getSemanticDiagnostics(source).flatMap(({ code, start, messageText }) => {
    if (code !== LIMIT_CODE || start === undefined) return [];
    const place = source.getLineAndCharacterOfPosition(start);
    const text = ts.flattenDiagnosticMessageText(messageText, " ");
    return [toDiagnostic({ file, line: place.line + 1, column: place.character + 1, code, text })];
  });
}

/** The project an app belongs to, written out in a folder of Conductor's. */
export interface CheckedProject {
  readonly root: string;
  readonly files: readonly string[];
  readonly borders: AppBorders;
}

interface JudgedApp {
  readonly program: Program;
  readonly root: string;
  readonly app: ProjectApp;
  readonly files: readonly string[];
}

/** The rules that look at one file and the types it uses. */
export function judgeFile(
  program: Program,
  root: string,
  file: string,
  filesWithErrors: ReadonlySet<string>,
): CheckDiagnostic[] {
  return [
    ...anyLeaks(program, root, [file], filesWithErrors),
    ...typedTraps(program, root, [file]),
    ...testsWithoutComparison(program, root, [file]),
  ];
}

/** What every answer in an app depends on besides its sources: the settings, and which packages are installed. */
function settingsKey(judged: JudgedApp): string {
  const { root, app, files } = judged;
  const packageTexts = files
    .filter((file) => /(?:^|\/)(?:package\.json|bun\.lock|bun\.lockb)$/.test(file))
    .map((file) => readFileSync(join(root, file)));
  const hasher = new Bun.CryptoHasher("sha256").update(
    JSON.stringify([RULES_VERSION, app.folder, app.libs, app.hasBun]),
  );
  for (const text of packageTexts) hasher.update(text);
  return hasher.digest("hex");
}

/** A key for each file that changes with anything its judgement depends on. */
function keysOf(judged: JudgedApp): (file: string, question: string) => string {
  const { program, root } = judged;
  const imports = importsByFile(program, root);
  const contentKeys = new Map(
    [...imports.keys()].map((file) => [
      file,
      Bun.hash(program.getSourceFile(join(root, file))?.text ?? "").toString(36),
    ]),
  );
  const start = settingsKey(judged);
  return (file, question) => {
    const reach = reachOf(file, imports).map((reached) => `${reached}:${contentKeys.get(reached) ?? ""}`);
    return new Bun.CryptoHasher("sha256").update(`${start}\n${question}\n${reach.join("\n")}`).digest("hex");
  };
}

/** Takes the answer from last time when nothing it depends on has changed. */
function remembered(memory: CheckMemory, key: string, judge: () => readonly CheckDiagnostic[]): CheckDiagnostic[] {
  const known = memory.read(key);
  if (known) return [...known];
  const findings = judge();
  memory.write(key, findings);
  return [...findings];
}

/** Every finding of one app that needs its types: type errors under Conductor's settings, and what they hide. */
export function checkApp(
  project: CheckedProject,
  app: ProjectApp,
  program: Program,
  memory: CheckMemory | null,
): CheckDiagnostic[] {
  const { root, files, borders } = project;
  const { sourceFiles } = app;
  const ownFiles = new Set(sourceFiles);
  const keyOf = memory && keysOf({ program, root, app, files });
  const recall = (file: string, question: string, judge: () => readonly CheckDiagnostic[]) =>
    memory && keyOf ? remembered(memory, keyOf(file, question), judge) : judge();
  const errors = typeErrorsOf(root, app)
    // A file of another app is judged there. What belongs to no app, such as a setting, is judged here.
    .filter((error) => ownFiles.has(error.file) || !/\.tsx?$/.test(error.file))
    .filter((error) => error.code !== UNTYPED_IMPORT_CODE)
    .map(toDiagnostic);
  const isLimit = (error: CheckDiagnostic) => error.ruleId === LIMIT_RULE;
  const filesAtLimit = [...new Set(errors.filter(isLimit).map((error) => error.file))];
  const confirmed = filesAtLimit.flatMap((file) => recall(file, "limit", () => limitsIn(program, root, file)));
  const typeErrors = [...errors.filter((error) => !isLimit(error)), ...confirmed];
  const filesWithErrors = new Set(typeErrors.map((error) => error.file));
  return [
    ...typeErrors,
    ...sourceFiles.flatMap((file) =>
      recall(file, `rules ${filesWithErrors.has(file)}`, () => judgeFile(program, root, file, filesWithErrors)),
    ),
    ...scanProject(program, root, sourceFiles),
    ...unusedExports(program, root, sourceFiles, files, borders),
  ];
}

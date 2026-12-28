import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { anyLeaks, UNTYPED_IMPORT_CODE } from "#src/capabilities/enforcement/application/any-leaks.ts";
import type { AppBorders } from "#src/capabilities/enforcement/application/app-borders.ts";
import type { CheckMemory } from "#src/capabilities/enforcement/application/check-memory.ts";
import {
  type AppProgram,
  COMPILER_VERSION,
  type Compiler,
} from "#src/capabilities/enforcement/application/compiler.ts";
import { reachOf } from "#src/capabilities/enforcement/application/file-reach.ts";
import { findFirstFix } from "#src/capabilities/enforcement/application/first-fix.ts";
import { programFiles } from "#src/capabilities/enforcement/application/program-files.ts";
import type { ProjectApp } from "#src/capabilities/enforcement/application/project-apps.ts";
import { scanProject } from "#src/capabilities/enforcement/application/project-scan.ts";
import { unusedExports } from "#src/capabilities/enforcement/application/spare-code.ts";
import { spareFiles } from "#src/capabilities/enforcement/application/spare-files.ts";
import { testsWithoutComparison } from "#src/capabilities/enforcement/application/test-comparisons.ts";
import { TEST_PATH } from "#src/capabilities/enforcement/application/trap-rules.ts";
import { type CompilerError, readTypeErrors } from "#src/capabilities/enforcement/application/type-errors.ts";
import { typedTraps } from "#src/capabilities/enforcement/application/typed-traps.ts";
import { COMPILER_OPTIONS } from "#src/capabilities/enforcement/domain/compiler-options.ts";
import { TYPE_ERROR_FIXES } from "#src/capabilities/enforcement/domain/right-code.ts";
import { CHECK_RULES, RULES_VERSION } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic, FirstFix } from "#src/capabilities/enforcement/domain/verdict.ts";

import { withoutSecrets } from "#src/shared/secret-shapes.ts";

/** Errors that leave no type unknown, so what is said about the types around them still holds. */
const HARMLESS_CODES = [6133, 6138, 6192, 6196, 6198, 6199, 6205, 7027, 7028, 7029, 7030, 4111, 4114, 1294, 1484, 2366];
const HARMLESS_RULES: ReadonlySet<string> = new Set(
  HARMLESS_CODES.map((code) => `${CHECK_RULES.typeError.id}-${code}`),
);

/** The types of Bun, from the project when it has them. A project is not refused for a package only the check needs. */
function bunTypesIn(root: string, folder: string): string {
  const places = [join(root, folder), root].map((path) => join(path, "node_modules", "@types", "bun"));
  return places.find((path) => existsSync(path)) ?? programFiles().bunTypes;
}

/**
 * The target is type-checked with Conductor's compiler and Conductor's
 * settings. Nothing in its own tsconfig.json is read: a setting that only says
 * where things are can still hide a file or swap a type.
 */
function settingsOf(root: string, app: ProjectApp): Record<string, unknown> {
  return { ...COMPILER_OPTIONS, lib: app.libs, types: app.hasBun ? [bunTypesIn(root, app.folder)] : [] };
}

/** Everything that has to be opened to judge one app. */
export interface OpenApp extends ProjectApp {
  /** The whole app: the rules ask it. */
  readonly program: AppProgram;
  /** What ships and what tests it, when the two run in different places. */
  readonly shares: readonly OpenShare[];
}

interface OpenShare {
  readonly files: ReadonlySet<string>;
  readonly program: AppProgram;
}

/**
 * What runs on a phone has no Bun, and its tests do. So the two are asked about
 * apart: a name that only the tests know is an error in what ships.
 */
export function openApp(compiler: Compiler, root: string, app: ProjectApp): OpenApp {
  const open = (share: ProjectApp) =>
    compiler.openApp(root, { rootFiles: share.sourceFiles, options: settingsOf(root, share) });
  const program = open(app);
  if (app.kind !== "phone" || !app.hasBun) {
    return { ...app, program, shares: [{ files: new Set(app.sourceFiles), program }] };
  }
  const shipped = { ...app, hasBun: false, sourceFiles: app.sourceFiles.filter((file) => !TEST_PATH.test(file)) };
  const tests = { ...app, sourceFiles: app.sourceFiles.filter((file) => TEST_PATH.test(file)) };
  const shares = [shipped, tests]
    .filter((share) => share.sourceFiles.length > 0)
    .map((share) => ({ files: new Set(share.sourceFiles), program: open(share) }));
  return { ...app, program, shares };
}

export function closeApp({ program, shares }: OpenApp): void {
  for (const opened of new Set([program, ...shares.map((share) => share.program)])) opened.close();
}

/** The type errors of an app. A file of another app is judged there; what belongs to no app, such as a setting, is judged here. */
function typeErrorsOf(app: OpenApp): CheckDiagnostic[] {
  return app.shares.flatMap(({ files, program }) =>
    readTypeErrors(program)
      .filter((error) => files.has(error.file) || !/\.tsx?$/.test(error.file))
      .filter((error) => error.code !== UNTYPED_IMPORT_CODE)
      .map(toDiagnostic),
  );
}

function toDiagnostic({ file, line, column, code, text }: CompilerError): CheckDiagnostic {
  const { id } = CHECK_RULES.typeError;
  const fixRecipe = TYPE_ERROR_FIXES[code] ?? CHECK_RULES.typeError.fixRecipe;
  return { ruleId: `${id}-${code}`, file, line, column, message: withoutSecrets(text), fixRecipe };
}

/** What judging one app needs to know of the project around it. */
export interface CheckedProject {
  readonly root: string;
  readonly files: readonly string[];
  readonly borders: AppBorders;
}

/** The rules that look at one file and the types it uses. */
export function judgeFiles(
  app: AppProgram,
  files: readonly string[],
  filesWithErrors: ReadonlySet<string>,
): CheckDiagnostic[] {
  return [...anyLeaks(app, files, filesWithErrors), ...typedTraps(app, files), ...testsWithoutComparison(app, files)];
}

/** What every answer in an app depends on besides its sources: the settings, and which packages are installed. */
function settingsKey({ root, files }: CheckedProject, app: OpenApp): string {
  const packageTexts = files
    .filter((file) => /(?:^|\/)(?:package\.json|bun\.lock|bun\.lockb)$/.test(file))
    .map((file) => readFileSync(join(root, file)));
  const hasher = new Bun.CryptoHasher("sha256").update(
    JSON.stringify([RULES_VERSION, COMPILER_VERSION, app.folder, app.libs, app.hasBun]),
  );
  for (const text of packageTexts) hasher.update(text);
  return hasher.digest("hex");
}

/** A key for each file that changes with anything its judgement depends on. */
function keysOf(project: CheckedProject, app: OpenApp): (file: string, question: string) => string {
  const { sources, targetsByFile } = app.program;
  const contentKeys = new Map([...sources].map(([file, source]) => [file, Bun.hash(source.text).toString(36)]));
  const start = settingsKey(project, app);
  return (file, question) => {
    const reach = reachOf(file, targetsByFile).map((reached) => `${reached}:${contentKeys.get(reached) ?? ""}`);
    return new Bun.CryptoHasher("sha256").update(`${start}\n${question}\n${reach.join("\n")}`).digest("hex");
  };
}

/** Judges the files whose answer is not known from last time, all together, and remembers what comes out. */
function judgeWithMemory(
  project: CheckedProject,
  app: OpenApp,
  filesWithErrors: ReadonlySet<string>,
  memory: CheckMemory,
): CheckDiagnostic[] {
  const keyOf = keysOf(project, app);
  const keys = new Map(app.sourceFiles.map((file) => [file, keyOf(file, `rules ${filesWithErrors.has(file)}`)]));
  const known = new Map([...keys].map(([file, key]) => [file, memory.read(key)]));
  const open = app.sourceFiles.filter((file) => !known.get(file));
  const found = Map.groupBy(judgeFiles(app.program, open, filesWithErrors), (finding) => finding.file);
  for (const file of open) memory.write(keys.get(file) ?? "", found.get(file) ?? []);
  return app.sourceFiles.flatMap((file) => [...(known.get(file) ?? found.get(file) ?? [])]);
}

export interface AppReport {
  readonly diagnostics: readonly CheckDiagnostic[];
  readonly filesWithErrors: ReadonlySet<string>;
  readonly firstFix: FirstFix | null;
}

/** Every finding of one app that needs its types: type errors under Conductor's settings, and what they hide. */
export function checkApp(project: CheckedProject, app: OpenApp, memory: CheckMemory | null): AppReport {
  const { root, files, borders } = project;
  const { program, sourceFiles } = app;
  const typeErrors = typeErrorsOf(app);
  // An unused name or a missing `return` leaves every type as it is.
  const filesWithErrors = new Set(
    typeErrors.filter((error) => !HARMLESS_RULES.has(error.ruleId)).map((error) => error.file),
  );
  const diagnostics = [
    ...typeErrors,
    ...(memory
      ? judgeWithMemory(project, app, filesWithErrors, memory)
      : judgeFiles(program, sourceFiles, filesWithErrors)),
    ...scanProject(program, sourceFiles),
    ...unusedExports(program, root, sourceFiles, files, borders),
    ...spareFiles(program, root, sourceFiles, files),
  ];
  return { diagnostics, filesWithErrors, firstFix: findFirstFix(program, typeErrors) };
}

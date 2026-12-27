import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Program } from "typescript-compiler";
import * as ts from "typescript-compiler";
import { anyLeaks, UNTYPED_IMPORT_CODE } from "#src/capabilities/enforcement/application/any-leaks.ts";
import { type CompilerError, findTypeErrors } from "#src/capabilities/enforcement/application/native-compiler.ts";
import { bunTypesPath } from "#src/capabilities/enforcement/application/program-files.ts";
import type { ProjectApp } from "#src/capabilities/enforcement/application/project-apps.ts";
import { scanProject } from "#src/capabilities/enforcement/application/project-scan.ts";
import { unusedExports } from "#src/capabilities/enforcement/application/spare-code.ts";
import { testsWithoutComparison } from "#src/capabilities/enforcement/application/test-comparisons.ts";
import { typedTraps } from "#src/capabilities/enforcement/application/typed-traps.ts";
import { COMPILER_OPTIONS } from "#src/capabilities/enforcement/domain/compiler-options.ts";
import { CHECK_RULES } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";

/** "Too complex to represent" is a limit of one compiler and no mistake in the code; the other one decides. */
const LIMIT_CODE = 2590;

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

/** The app as the compiler inside Conductor reads it; the rules that need types ask it. */
export function programOf(root: string, app: ProjectApp, previous?: Program): Program {
  const compilerConfig = ts.convertCompilerOptionsFromJson(settingsOf(root, app), root);
  const host = ts.createCompilerHost(compilerConfig.options, true);
  // Type roots and relative lookups resolve from the target, never from Conductor's cwd.
  host.getCurrentDirectory = () => root;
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

/** Whether the compiler inside Conductor also refuses the file at this limit. */
function isConfirmed(program: Program, root: string, error: CompilerError): boolean {
  if (error.code !== LIMIT_CODE) return true;
  const source = program.getSourceFile(join(root, error.file));
  return source !== undefined && program.getSemanticDiagnostics(source).some(({ code }) => code === LIMIT_CODE);
}

/** Every finding of one app that needs its types: type errors under Conductor's settings, and what they hide. */
export function checkApp(root: string, app: ProjectApp, files: readonly string[]): CheckDiagnostic[] {
  const { sourceFiles } = app;
  const program = programOf(root, app);
  const ownFiles = new Set(sourceFiles);
  const errors = findTypeErrors(root, sourceFiles, settingsOf(root, app))
    // A file of another app is judged there. What belongs to no app, such as a setting, is judged here.
    .filter((error) => ownFiles.has(error.file) || !/\.tsx?$/.test(error.file))
    .filter((error) => error.code !== UNTYPED_IMPORT_CODE && isConfirmed(program, root, error));
  const filesWithErrors = new Set(errors.map((error) => error.file));
  return [
    ...errors.map(toDiagnostic),
    ...anyLeaks(program, root, sourceFiles, filesWithErrors),
    ...typedTraps(program, root, sourceFiles),
    ...testsWithoutComparison(program, root, sourceFiles),
    ...scanProject(program, root, sourceFiles),
    ...unusedExports(program, root, sourceFiles, files),
  ];
}

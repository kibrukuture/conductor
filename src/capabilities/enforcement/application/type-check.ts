import { existsSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { Diagnostic } from "typescript-compiler";
import * as ts from "typescript-compiler";
import { anyLeaks, UNTYPED_IMPORT_CODE } from "#src/capabilities/enforcement/application/any-leaks.ts";
import { scanProject } from "#src/capabilities/enforcement/application/project-scan.ts";
import { spareCode } from "#src/capabilities/enforcement/application/spare-code.ts";
import { typedTraps } from "#src/capabilities/enforcement/application/typed-traps.ts";
import { COMPILER_OPTIONS, libsFor } from "#src/capabilities/enforcement/domain/compiler-options.ts";
import { CHECK_RULES } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";

/**
 * The target is type-checked with Conductor's compiler and Conductor's
 * settings. Nothing in its own tsconfig.json is read: a setting that only says
 * where things are can still hide a file or swap a type.
 */
function typeError(file: string, line: number, column: number, code: number, text: string): CheckDiagnostic {
  return {
    ruleId: `${CHECK_RULES.typeError.id}-${code}`,
    file,
    line,
    column,
    message: text,
    fixRecipe: CHECK_RULES.typeError.fixRecipe,
  };
}

/** The types of Bun, from the project when it has them. A project is not refused for a package only the check needs. */
function bunTypesPath(root: string): string {
  if (existsSync(join(root, "node_modules", "@types", "bun"))) return "bun";
  return dirname(Bun.resolveSync("@types/bun/package.json", import.meta.dir));
}

function toDiagnostic(root: string, diagnostic: Diagnostic): CheckDiagnostic {
  const text = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
  const file = diagnostic.file;
  if (!file || diagnostic.start === undefined) return typeError("tsconfig.json", 1, 1, diagnostic.code, text);
  const position = file.getLineAndCharacterOfPosition(diagnostic.start);
  const path = relative(root, file.fileName).split(sep).join("/");
  return typeError(path, position.line + 1, position.character + 1, diagnostic.code, text);
}

/** Every type error in the target's TypeScript sources under Conductor's settings. */
export function typeCheck(root: string, sourceFiles: readonly string[], files: readonly string[]): CheckDiagnostic[] {
  const raw = { ...COMPILER_OPTIONS, lib: libsFor(files), types: [bunTypesPath(root)] };
  const compilerConfig = ts.convertCompilerOptionsFromJson(raw, root);
  const host = ts.createCompilerHost(compilerConfig.options, true);
  // Type roots and relative lookups resolve from the target, never from Conductor's cwd.
  host.getCurrentDirectory = () => root;
  const program = ts.createProgram({
    rootNames: sourceFiles.map((file) => join(root, file)),
    options: compilerConfig.options,
    host,
  });
  const findings = ts
    .getPreEmitDiagnostics(program)
    .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
    .filter((diagnostic) => diagnostic.code !== UNTYPED_IMPORT_CODE)
    .map((diagnostic) => toDiagnostic(root, diagnostic));
  return [
    ...findings,
    ...anyLeaks(program, root, sourceFiles),
    ...typedTraps(program, root, sourceFiles),
    ...scanProject(program, root, sourceFiles),
    ...spareCode(program, root, sourceFiles, files),
  ];
}

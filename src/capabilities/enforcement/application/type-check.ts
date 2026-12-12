import { existsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { Diagnostic } from "typescript-compiler";
import * as ts from "typescript-compiler";
import { anyLeaks, UNTYPED_IMPORT_CODE } from "#src/capabilities/enforcement/application/any-leaks.ts";
import { scanProject } from "#src/capabilities/enforcement/application/project-scan.ts";
import { typedTraps } from "#src/capabilities/enforcement/application/typed-traps.ts";
import { CHECK_RULES } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";
import { asRecord } from "#src/shared/core.ts";

/**
 * The target is type-checked with Conductor's compiler and Conductor's
 * settings. The target's tsconfig may only say where things are (paths, jsx,
 * lib, types); it can never turn a strictness flag off,
 * and its `extends` is not followed.
 */
const TARGET_OPTION_KEYS: readonly string[] = ["paths", "baseUrl", "jsx", "lib", "types"];

const BASE_OPTIONS: Readonly<Record<string, unknown>> = {
  lib: ["ESNext"],
  target: "ESNext",
  module: "Preserve",
  moduleDetection: "force",
  jsx: "react-jsx",
  types: ["bun"],
  moduleResolution: "bundler",
  allowImportingTsExtensions: true,
  verbatimModuleSyntax: true,
};

const FORCED_OPTIONS: Readonly<Record<string, unknown>> = {
  strict: true,
  exactOptionalPropertyTypes: true,
  noPropertyAccessFromIndexSignature: true,
  noUncheckedIndexedAccess: true,
  noImplicitOverride: true,
  noFallthroughCasesInSwitch: true,
  noImplicitReturns: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  allowUnreachableCode: false,
  allowUnusedLabels: false,
  strictBuiltinIteratorReturn: true,
  erasableSyntaxOnly: true,
  noUncheckedSideEffectImports: true,
  allowJs: false,
  checkJs: false,
  noEmit: true,
  skipLibCheck: true,
};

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

/** Only the location options of the target's own tsconfig, as raw JSON. */
function targetLocationOptions(root: string): { options: Record<string, unknown>; errors: CheckDiagnostic[] } {
  const path = join(root, "tsconfig.json");
  if (!existsSync(path)) return { options: {}, errors: [] };
  const parsed = ts.readConfigFile(path, (file) => ts.sys.readFile(file));
  if (parsed.error) {
    const text = ts.flattenDiagnosticMessageText(parsed.error.messageText, " ");
    return { options: {}, errors: [typeError("tsconfig.json", 1, 1, parsed.error.code, text)] };
  }
  const config: unknown = parsed.config;
  const compilerOptions = asRecord(asRecord(config)?.["compilerOptions"]);
  if (!compilerOptions) return { options: {}, errors: [] };
  const options: Record<string, unknown> = {};
  for (const key of TARGET_OPTION_KEYS) {
    if (key in compilerOptions) options[key] = compilerOptions[key];
  }
  return { options, errors: [] };
}

function toDiagnostic(root: string, diagnostic: Diagnostic): CheckDiagnostic {
  const text = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
  const file = diagnostic.file;
  if (!file || diagnostic.start === undefined) return typeError("tsconfig.json", 1, 1, diagnostic.code, text);
  const position = file.getLineAndCharacterOfPosition(diagnostic.start);
  const path = relative(root, file.fileName).split(sep).join("/");
  return typeError(path, position.line + 1, position.character + 1, diagnostic.code, text);
}

/** Every type error in the target's TypeScript sources under the forced settings. */
export function typeCheck(root: string, sourceFiles: readonly string[]): CheckDiagnostic[] {
  const target = targetLocationOptions(root);
  const raw = { ...BASE_OPTIONS, ...target.options, ...FORCED_OPTIONS };
  const compilerConfig = ts.convertCompilerOptionsFromJson(raw, root);
  const errors = [...target.errors, ...compilerConfig.errors.map((diagnostic) => toDiagnostic(root, diagnostic))];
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
    ...errors,
    ...findings,
    ...anyLeaks(program, root, sourceFiles),
    ...typedTraps(program, root, sourceFiles),
    ...scanProject(program, root, sourceFiles),
  ];
}

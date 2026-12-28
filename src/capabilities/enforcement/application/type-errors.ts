import type { Diagnostic } from "typescript/sync";
import type { AppProgram } from "#src/capabilities/enforcement/application/compiler.ts";

/** One error of the compiler, at its place in the project. */
export interface CompilerError {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly code: number;
  readonly text: string;
}

/** The message with the reasons below it, as one line. */
function textOf(error: Diagnostic): string {
  return [error.text, ...(error.messageChain ?? []).map(textOf)].join(" ");
}

/** Every type error of an app. What belongs to no file of the project, such as a setting, is put to its package.json. */
export function readTypeErrors(app: AppProgram): CompilerError[] {
  const seen = new Set<string>();
  return app.errors().flatMap((error) => {
    const file = (error.fileName && app.pathOf(error.fileName)) || "package.json";
    const line = (error.startPosition?.line ?? 0) + 1;
    const column = (error.startPosition?.character ?? 0) + 1;
    const text = textOf(error);
    const key = `${file}:${line}:${column} ${error.code} ${text}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ file, line, column, code: error.code, text }];
  });
}

import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import type { SourceFile } from "typescript/ast";
import { readAppBorders } from "#src/capabilities/enforcement/application/app-borders.ts";
import type { CheckMemory } from "#src/capabilities/enforcement/application/check-memory.ts";
import { readScope } from "#src/capabilities/enforcement/application/check-scope.ts";
import type { Compiler } from "#src/capabilities/enforcement/application/compiler.ts";
import { applyOwnRules, readOwnRules } from "#src/capabilities/enforcement/application/own-rules.ts";
import { readApps } from "#src/capabilities/enforcement/application/project-apps.ts";
import { copiesIn } from "#src/capabilities/enforcement/application/spare-code.ts";
import { scanSource } from "#src/capabilities/enforcement/application/syntax-scan.ts";
import {
  checkApp,
  closeApp,
  judgeFiles,
  type OpenApp,
  openApp,
} from "#src/capabilities/enforcement/application/type-check.ts";
import type { CheckDiagnostic, CheckScope, FirstFix } from "#src/capabilities/enforcement/domain/verdict.ts";

export interface SessionReport {
  readonly diagnostics: readonly CheckDiagnostic[];
  readonly scope: CheckScope;
  readonly firstFix?: FirstFix;
}

/**
 * A project folder being judged. One check opens it once; a live check keeps it
 * open, and what has not changed on disk is neither read nor judged again.
 */
export class CheckSession {
  private readonly root: string;
  private readonly memory: CheckMemory | null;
  private readonly compiler: Compiler;
  /** What the text of each file breaks. A text that is the same breaks the same. */
  private readonly syntaxFindings = new Map<string, { readonly text: string; readonly found: CheckDiagnostic[] }>();
  private apps: readonly OpenApp[] = [];
  private files: readonly string[] = [];
  /** As of the last whole judgement. */
  private filesWithErrors: ReadonlySet<string> = new Set();

  constructor(root: string, memory: CheckMemory | null, compiler: Compiler) {
    this.root = root;
    this.memory = memory;
    this.compiler = compiler;
  }

  /** Takes in the files as they are now. The compiler keeps what has not changed as long as something still uses it. */
  open(files: readonly string[], sourceFiles: readonly string[]): void {
    const before = this.apps;
    this.files = files;
    this.apps = readApps(this.root, sourceFiles, files).map((app) => openApp(this.compiler, this.root, app));
    for (const app of before) closeApp(app);
  }

  /** Every finding of the whole project. */
  judge(): SessionReport {
    // In the order of their names, so the same project always gets the same answer.
    const sources = new Map(this.apps.flatMap((app) => this.sourcesOf(app)).toSorted(([a], [b]) => (a < b ? -1 : 1)));
    const borders = readAppBorders(this.apps);
    const project = { root: this.root, files: this.files, borders };
    const reports = this.apps.map((app) => checkApp(project, app, this.memory));
    this.filesWithErrors = new Set(reports.flatMap((report) => [...report.filesWithErrors]));
    const firstFix = reports
      .flatMap((report) => report.firstFix ?? [])
      .toSorted((a, b) => b.findingCount - a.findingCount)[0];
    return {
      diagnostics: [
        ...[...sources].flatMap(([file, source]) => this.syntaxOf(file, source)),
        ...copiesIn(sources),
        ...applyOwnRules(this.compiler, readOwnRules(this.root, this.compiler), sources),
        ...reports.flatMap((report) => report.diagnostics),
      ],
      scope: readScope(this.apps, this.files),
      ...(firstFix ? { firstFix } : {}),
    };
  }

  /**
   * What is wrong inside these files, without asking what the change means for
   * the rest of the project: the answer for whoever is still writing.
   */
  judgeOnly(changed: ReadonlySet<string>): CheckDiagnostic[] {
    return this.apps.flatMap((app) => {
      const sources = this.sourcesOf(app).filter(([file]) => changed.has(file));
      const files = sources.map(([file]) => file);
      return [
        ...sources.flatMap(([file, source]) => this.syntaxOf(file, source)),
        ...judgeFiles(app.program, files, this.filesWithErrors),
      ];
    });
  }

  private sourcesOf({ program, sourceFiles }: OpenApp): [string, SourceFile][] {
    return sourceFiles.flatMap((file): [string, SourceFile][] => {
      const source = program.sources.get(file);
      return source ? [[file, source]] : [];
    });
  }

  private syntaxOf(file: string, source: SourceFile): readonly CheckDiagnostic[] {
    const known = this.syntaxFindings.get(file);
    if (known?.text === source.text) return known.found;
    const found = scanSource(source, file, this.packageDirOf(file));
    this.syntaxFindings.set(file, { text: source.text, found });
    return found;
  }

  /** The folder of the nearest package.json above the file, relative to the project. */
  private packageDirOf(file: string): string {
    let dir = posix.dirname(file);
    while (dir !== "." && !existsSync(join(this.root, dir, "package.json"))) dir = posix.dirname(dir);
    return dir === "." ? "" : dir;
  }
}

import { existsSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import type { Program, SourceFile } from "typescript-compiler";
import { readAppBorders } from "#src/capabilities/enforcement/application/app-borders.ts";
import type { CheckMemory } from "#src/capabilities/enforcement/application/check-memory.ts";
import { readScope } from "#src/capabilities/enforcement/application/check-scope.ts";
import { type ProjectApp, readApps } from "#src/capabilities/enforcement/application/project-apps.ts";
import { copiesIn } from "#src/capabilities/enforcement/application/spare-code.ts";
import { scanSource } from "#src/capabilities/enforcement/application/syntax-scan.ts";
import { checkApp, judgeFile, programOf } from "#src/capabilities/enforcement/application/type-check.ts";
import type { CheckDiagnostic, CheckScope } from "#src/capabilities/enforcement/domain/verdict.ts";

export interface SessionReport {
  readonly diagnostics: readonly CheckDiagnostic[];
  readonly scope: CheckScope;
}

/**
 * A project folder being judged. One check opens it once; a live check keeps it
 * open, and what has not changed on disk is neither read nor judged again.
 */
export class CheckSession {
  private readonly root: string;
  private readonly memory: CheckMemory | null;
  /** Every file the compiler read, by its full path, with the state of the disk it was read at. */
  private readonly readFiles = new Map<string, { readonly stamp: string; readonly source: SourceFile }>();
  private readonly syntaxFindings = new WeakMap<SourceFile, readonly CheckDiagnostic[]>();
  private readonly programs = new Map<string, Program>();
  private apps: readonly ProjectApp[] = [];
  private files: readonly string[] = [];

  constructor(root: string, memory: CheckMemory | null) {
    this.root = root;
    this.memory = memory;
  }

  /** Takes in which files there are now. Files of packages are taken to stay as they are. */
  open(files: readonly string[], sourceFiles: readonly string[]): void {
    this.files = files;
    this.apps = readApps(this.root, sourceFiles, files);
    const folders = new Set(this.apps.map((app) => app.folder));
    for (const folder of this.programs.keys()) if (!folders.has(folder)) this.programs.delete(folder);
    for (const app of this.apps) {
      const previous = this.programs.get(app.folder);
      this.programs.set(
        app.folder,
        programOf(this.root, app, (path, read) => this.sourceOf(path, read), previous),
      );
    }
  }

  /** Every finding of the whole project. */
  judge(): SessionReport {
    const sources = new Map(this.apps.flatMap((app) => this.sourcesOf(app)));
    const borders = readAppBorders(this.root, this.apps, sources);
    const project = { root: this.root, files: this.files, borders };
    return {
      diagnostics: [
        ...[...sources].flatMap(([file, source]) => this.syntaxOf(file, source)),
        ...copiesIn(sources),
        ...this.apps.flatMap((app) => checkApp(project, app, this.programIn(app), this.memory)),
      ],
      scope: readScope(this.apps, this.files),
    };
  }

  /**
   * What is wrong inside these files, without asking what the change means for
   * the rest of the project: the answer for whoever is still writing.
   */
  judgeOnly(changed: ReadonlySet<string>, filesWithErrors: ReadonlySet<string>): CheckDiagnostic[] {
    return this.apps.flatMap((app) =>
      this.sourcesOf(app)
        .filter(([file]) => changed.has(file))
        .flatMap(([file, source]) => [
          ...this.syntaxOf(file, source),
          ...judgeFile(this.programIn(app), this.root, file, filesWithErrors),
        ]),
    );
  }

  private programIn(app: ProjectApp): Program {
    const program = this.programs.get(app.folder);
    if (!program) throw new Error(`the app in ${app.folder || "."} was not opened`);
    return program;
  }

  private sourcesOf(app: ProjectApp): [string, SourceFile][] {
    const program = this.programIn(app);
    return app.sourceFiles.flatMap((file): [string, SourceFile][] => {
      const source = program.getSourceFile(join(this.root, file));
      return source ? [[file, source]] : [];
    });
  }

  private syntaxOf(file: string, source: SourceFile): readonly CheckDiagnostic[] {
    const known = this.syntaxFindings.get(source);
    if (known) return known;
    const findings = scanSource(source, file, this.packageDirOf(file));
    this.syntaxFindings.set(source, findings);
    return findings;
  }

  /** The folder of the nearest package.json above the file, relative to the project. */
  private packageDirOf(file: string): string {
    let dir = posix.dirname(file);
    while (dir !== "." && !existsSync(join(this.root, dir, "package.json"))) dir = posix.dirname(dir);
    return dir === "." ? "" : dir;
  }

  private sourceOf(path: string, read: () => SourceFile | undefined): SourceFile | undefined {
    const known = this.readFiles.get(path);
    if (known && (path.includes("/node_modules/") || known.stamp === stampOf(path))) return known.source;
    const source = read();
    if (source) this.readFiles.set(path, { stamp: stampOf(path), source });
    else this.readFiles.delete(path);
    return source;
  }
}

/** Changes whenever the file does. */
function stampOf(path: string): string {
  const stats = statSync(path, { throwIfNoEntry: false });
  return stats ? `${stats.mtimeMs}:${stats.size}` : "gone";
}

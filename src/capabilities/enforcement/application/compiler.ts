import { join, relative, sep } from "node:path";
import type { Node, SourceFile, StringLiteralLikeNode } from "typescript/ast";
import * as ts from "typescript/ast";
import { version } from "typescript/package.json";
import type { APIRequestGenerator, Checker, CompilerOptions, Diagnostic, Program, Symbol, Type } from "typescript/sync";
import { API } from "typescript/sync";
import { programFiles } from "#src/capabilities/enforcement/application/program-files.ts";
import { importedPath } from "#src/capabilities/enforcement/application/trap-rules.ts";
import { CompilerLine } from "#src/shared/compiler-line.ts";

/**
 * Something to ask the compiler. It is a program of its own, so a question costs a
 * trip; written this way, thousands of them travel together.
 */
export type Question<T> = APIRequestGenerator<T>;

/** So many questions go at once: enough to save the trips, and few enough to forget the answers in between. */
const QUESTIONS_AT_ONCE = 20_000;
const NODES_AT_ONCE = 10_000;

/** Which compiler judged. */
export const COMPILER_VERSION = version;

/** One import, as it is written, and the file of the project it leads to. */
export interface FileImport {
  readonly from: string;
  /** The import, the export, or the call of `import()`. */
  readonly importing: Node;
  readonly target: string;
}

export interface ProgramSettings {
  readonly rootFiles: readonly string[];
  readonly options: Readonly<Record<string, unknown>>;
}

function inPieces<T, R>(entries: readonly T[], size: number, take: (piece: readonly T[]) => readonly R[]): R[] {
  const taken: R[] = [];
  for (let start = 0; start < entries.length; start += size) {
    for (const entry of take(entries.slice(start, start + size))) taken.push(entry);
  }
  return taken;
}

/** One app as the compiler sees it. Paths are those of the project, with `/`, and never leave it. */
export class AppProgram {
  readonly checker: Checker;
  /** Every file the app reaches that is the project's own, files of other apps included. */
  readonly sources: ReadonlyMap<string, SourceFile>;
  readonly imports: readonly FileImport[];
  /** Which files each file imports. */
  readonly targetsByFile: ReadonlyMap<string, readonly string[]>;
  private readonly api: API;
  private readonly program: Program;
  private readonly root: string;
  private readonly knownTypes = new WeakMap<Node, Type>();

  constructor(api: API, program: Program, root: string) {
    this.api = api;
    this.program = program;
    this.root = root;
    this.checker = program.getProject().checker;
    this.sources = this.readSources();
    this.imports = this.readImports();
    const byFile = Map.groupBy(this.imports, (entry) => entry.from);
    this.targetsByFile = new Map([...byFile].map(([file, list]) => [file, list.map((entry) => entry.target)]));
  }

  /** Every error the compiler has to report, in the project's own words. */
  errors(): readonly Diagnostic[] {
    const syntax = this.program.getSyntacticDiagnostics();
    // What does not even parse makes every other error a guess.
    if (syntax.length > 0) return syntax;
    return [
      ...this.program.getProgramDiagnostics(),
      ...this.program.getGlobalDiagnostics(),
      ...this.program.getSemanticDiagnostics(),
    ];
  }

  /** The type of each node. Several rules look at the same places, and each is asked about once. */
  typesAt(nodes: readonly Node[]): (Type | undefined)[] {
    const open = [...new Set(nodes)].filter((node) => !this.knownTypes.has(node));
    const types = inPieces(open, NODES_AT_ONCE, (piece) => this.checker.getTypeAtLocation(piece));
    for (const [index, node] of open.entries()) {
      const type = types[index];
      if (type) this.knownTypes.set(node, type);
    }
    return nodes.map((node) => this.knownTypes.get(node));
  }

  symbolsAt(nodes: readonly Node[]): (Symbol | undefined)[] {
    return inPieces(nodes, NODES_AT_ONCE, (piece) => this.checker.getSymbolAtLocation(piece));
  }

  /** Answers for many entries of which some come down to the same question, by its key. */
  askOnce<E, T>(entries: readonly E[], keyOf: (entry: E) => string, question: (entry: E) => Question<T>): T[] {
    const first = new Map(entries.map((entry) => [keyOf(entry), entry]));
    const answers = this.ask([...first.values()].map(question));
    const byKey = new Map([...first.keys()].map((key, index) => [key, answers[index]]));
    return entries.flatMap((entry) => byKey.get(keyOf(entry)) ?? []);
  }

  ask<T>(questions: readonly Question<T>[]): T[] {
    return inPieces(questions, QUESTIONS_AT_ONCE, (piece) => this.api.batch(...piece));
  }

  /** The path inside the project, or null for a file of a package or of the language. */
  pathOf(fileName: string): string | null {
    const path = relative(this.root, fileName).split(sep).join("/");
    return path.startsWith("../") || path.includes("node_modules/") || fileName.includes("://") ? null : path;
  }

  close(): void {
    this.program.dispose();
  }

  /** In the order of their names, so the same project always gets the same answer. */
  private readSources(): Map<string, SourceFile> {
    const found = this.program.getSourceFileNames().flatMap((fileName): [string, SourceFile][] => {
      const path = this.pathOf(fileName);
      const source = path === null ? undefined : this.program.getSourceFile(fileName);
      return path !== null && source ? [[path, source]] : [];
    });
    return new Map(found.toSorted(([a], [b]) => (a < b ? -1 : 1)));
  }

  private readImports(): FileImport[] {
    const found = [...this.sources].flatMap(([from, source]) =>
      listImports(source).map((entry) => ({ ...entry, from, source })),
    );
    const { program } = this;
    function* targetOf({ source, path }: WrittenImport & { readonly source: SourceFile }): Question<string | null> {
      const mode = yield* program.getModeForUsageLocation.gen(source.fileName, path);
      const resolved = yield* program.getResolvedModule.gen(source.fileName, path.text, mode);
      return resolved?.resolvedFileName ?? null;
    }
    const targets = this.ask(found.map(targetOf));
    return found.flatMap(({ from, importing }, index) => {
      const fileName = targets[index];
      const target = fileName ? this.pathOf(fileName) : null;
      return target !== null && this.sources.has(target) ? [{ from, importing, target }] : [];
    });
  }
}

interface WrittenImport {
  readonly importing: Node;
  readonly path: StringLiteralLikeNode;
}

/** The imports written in a file. */
export function listImports(source: SourceFile): WrittenImport[] {
  const imports: WrittenImport[] = [];
  const visit = (node: Node): void => {
    const path = importedPath(node);
    if (path && ts.isStringLiteralLikeNode(path)) imports.push({ importing: node, path });
    node.forEachChild(visit);
  };
  visit(source);
  return imports;
}

/** The compiler, started once for a check and stopped with it. */
export class Compiler {
  private readonly api: API;

  constructor(folder: string) {
    this.api = new API({ transport: new CompilerLine(programFiles().nativeCompiler, folder) });
  }

  /** Reads the text of one file, without asking what anything in it means. */
  parse(file: string, text: string): SourceFile {
    return this.api.createSourceFile(join("/", file), text).sourceFile;
  }

  /** What is wrong with the text as such. */
  syntaxErrors(file: string, text: string): string[] {
    const { diagnostics } = this.api.transpileModule(text, { fileName: join("/", file), reportDiagnostics: true });
    return (diagnostics ?? []).map((error) => error.text);
  }

  openApp(root: string, settings: ProgramSettings): AppProgram {
    const rootFiles = settings.rootFiles.map((file) => join(root, file));
    return new AppProgram(this.api, this.api.createProgram(rootFiles, this.optionsOf(root, settings)), root);
  }

  close(): void {
    this.api.close();
  }

  private optionsOf(root: string, { options }: ProgramSettings): CompilerOptions {
    const parsed = this.api.parseJsonConfigFileContent(
      { compilerOptions: options, files: [] },
      { configDirectory: root },
    );
    return parsed.options;
  }
}

/** Lets some work use a compiler, and stops it however the work ends. */
export function withCompiler<T>(folder: string, work: (compiler: Compiler) => T): T {
  const compiler = new Compiler(folder);
  try {
    return work(compiler);
  } finally {
    compiler.close();
  }
}

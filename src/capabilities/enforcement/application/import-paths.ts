import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { Node } from "typescript/ast";
import * as ts from "typescript/ast";
import type { Compiler } from "#src/capabilities/enforcement/application/compiler.ts";
import { workspacePackages } from "#src/capabilities/enforcement/application/package-install.ts";
import { importedPath } from "#src/capabilities/enforcement/application/trap-rules.ts";

/** What package.json files must say for the rewritten imports to work, by folder. */
export interface ImportNeeds {
  /** Top folders that need an entry such as `#lib/*`. `""` stands for files next to package.json. */
  readonly folders: Map<string, Set<string>>;
  /** Other packages of the repository that are used and have to be declared. */
  readonly packages: Map<string, Set<string>>;
}

export interface ImportRewrite {
  readonly compiler: Compiler;
  readonly rootPath: string;
  /** The files whose imports are written anew. */
  readonly sourceFiles: readonly string[];
  readonly packageFiles: readonly string[];
}

const SOURCE_FILE = /\.tsx?$/;
/** Calls that name a module to replace it in a test; the name must match the import. */
const MODULE_CALLS: ReadonlySet<string> = new Set([
  "mock",
  "module",
  "doMock",
  "unmock",
  "importActual",
  "requireActual",
]);
const ENDINGS = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"];

/** The file a path without its ending stands for, or null when there is none. */
function existingFile(rootPath: string, path: string): string | null {
  const typed = path.replace(/\.(?:jsx?|mjs)$/, "");
  const candidates = [...ENDINGS.map((ending) => `${path}${ending}`), `${typed}.ts`, `${typed}.tsx`];
  return (
    candidates.find((candidate) => {
      const full = join(rootPath, candidate);
      return existsSync(full) && statSync(full).isFile();
    }) ?? null
  );
}

function packageDirOf(file: string, packageDirs: ReadonlySet<string>): string {
  let dir = posix.dirname(file);
  while (dir !== "." && !packageDirs.has(dir)) dir = posix.dirname(dir);
  return dir === "." ? "" : dir;
}

function note(needs: Map<string, Set<string>>, packageDir: string, name: string): void {
  const names = needs.get(packageDir) ?? new Set();
  names.add(name);
  needs.set(packageDir, names);
}

/** The module names written in a file, at their place in the text. */
function listModuleNames(sourceFile: ts.SourceFile): ts.StringLiteralLikeNode[] {
  const literals: ts.StringLiteralLikeNode[] = [];
  const visit = (node: Node): void => {
    const path = importedPath(node);
    if (path && ts.isStringLiteralLikeNode(path)) literals.push(path);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const [first] = node.arguments;
      if (first && ts.isStringLiteralLikeNode(first) && MODULE_CALLS.has(node.expression.name.text))
        literals.push(first);
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return literals;
}

/**
 * Writes every import the one way Conductor allows: `#src/price.ts` inside the
 * package, the package's name outside it, always with the file's full name.
 * Where a file lies decides it, so no model has to. `@/price` is read as the
 * habit it is: the package's `src` folder, or the package itself. An import
 * that leads to no file is left alone; the check says what is wrong with it.
 */
export function rewriteImports({ compiler, rootPath, sourceFiles, packageFiles }: ImportRewrite): ImportNeeds {
  const needs: ImportNeeds = { folders: new Map(), packages: new Map() };
  const packageDirs = new Set(packageFiles.map((path) => posix.dirname(path)));
  const ownPackages = workspacePackages(rootPath, packageFiles);
  const nameOfDir = new Map([...ownPackages].map(([name, dir]) => [dir, name]));

  const targetOf = (file: string, packageDir: string, name: string): string | null => {
    if (/^\.\.?(?:\/|$)/.test(name)) return existingFile(rootPath, posix.join(posix.dirname(file), name));
    if (!/^[@~]\//.test(name)) return null;
    const rest = name.slice(2);
    return (
      existingFile(rootPath, posix.join(packageDir, "src", rest)) ??
      existingFile(rootPath, posix.join(packageDir, rest))
    );
  };

  const rewritten = (file: string, packageDir: string, name: string): string => {
    const owner = [...ownPackages.keys()].find((own) => name === own || name.startsWith(`${own}/`));
    if (owner) {
      if (ownPackages.get(owner) !== packageDir) note(needs.packages, packageDir, owner);
      return name;
    }
    const target = targetOf(file, packageDir, name);
    if (target === null) return name;
    const targetDir = packageDirOf(target, packageDirs);
    const inside = posix.relative(targetDir, target);
    if (targetDir !== packageDir) {
      const targetName = nameOfDir.get(targetDir);
      if (targetName === undefined) return name;
      note(needs.packages, packageDir, targetName);
      return `${targetName}/${inside}`;
    }
    const [folder = "", ...rest] = inside.split("/");
    note(needs.folders, packageDir, rest.length > 0 ? folder : "");
    return rest.length > 0 ? `#${inside}` : `#root/${inside}`;
  };

  for (const file of sourceFiles) {
    const path = join(rootPath, file);
    if (!SOURCE_FILE.test(file) || !existsSync(path)) continue;
    const before = readFileSync(path, "utf8");
    const sourceFile = compiler.parse(file, before);
    const packageDir = packageDirOf(file, packageDirs);
    let after = before;
    // From the end, so the places still to come stay where they are.
    for (const literal of listModuleNames(sourceFile).toReversed()) {
      const name = rewritten(file, packageDir, literal.text);
      if (name === literal.text) continue;
      const start = literal.getStart(sourceFile) + 1;
      after = `${after.slice(0, start)}${name}${after.slice(literal.getEnd() - 1)}`;
    }
    if (after !== before) writeFileSync(path, after);
  }
  return needs;
}

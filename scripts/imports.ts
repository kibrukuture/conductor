import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { parse } from "@babel/parser";
import * as t from "@babel/types";

const ROOT_DIRS = ["src", "test", "bench", "scripts", "bin", "demo"] as const;

/** Internal roots that may be imported through a package subpath. */
const ALIASES: Record<string, string> = {
  "#src": "src",
  "#test": "test",
  "#bench": "bench",
  "#scripts": "scripts",
};

export interface ImportReport {
  readonly path: string;
  readonly line: number;
  readonly specifier: string;
  readonly reason: string;
}

interface SourceEntry {
  readonly value: string;
  readonly line: number;
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".conductor") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(path));
    else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) found.push(path);
  }
  return found;
}

function sourceOf(node: t.Node): SourceEntry | null {
  if (t.isImportDeclaration(node) || t.isExportNamedDeclaration(node) || t.isExportAllDeclaration(node)) {
    const source = node.source;
    if (!source) return null;
    return { value: source.value, line: source.loc?.start.line ?? 1 };
  }
  if (t.isImportExpression(node) && t.isStringLiteral(node.source)) {
    return { value: node.source.value, line: node.source.loc?.start.line ?? 1 };
  }
  if (t.isCallExpression(node) && t.isImport(node.callee)) {
    const argument = node.arguments[0];
    if (argument && t.isStringLiteral(argument)) {
      return { value: argument.value, line: argument.loc?.start.line ?? 1 };
    }
  }
  return null;
}

function classify(specifier: string): "external" | "internal" | "forbidden" {
  if (specifier.startsWith("node:") || specifier.startsWith("bun:")) return "external";
  if (specifier.startsWith("#")) return "internal";
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("~")) return "forbidden";
  return "external";
}

function checkSpecifier(specifier: string, root: string, from: string): string | null {
  const kind = classify(specifier);
  if (kind === "external") return null;
  if (kind === "forbidden") {
    return `internal imports must use #src/, #test/, #bench/ or #scripts/, not ${specifier}`;
  }
  const slash = specifier.indexOf("/");
  if (slash === -1) return `alias ${specifier} has no subpath`;
  const prefix = specifier.slice(0, slash);
  const baseDir = ALIASES[prefix];
  if (!baseDir) return `unknown alias ${prefix}; known aliases are #src, #test, #bench and #scripts`;
  if (from.startsWith("src/") && prefix !== "#src") {
    return `source files may only import through #src/, not ${specifier}`;
  }
  const rest = specifier.slice(slash + 1);
  if (!rest.endsWith(".ts") && !rest.endsWith(".tsx")) {
    return `internal import ${specifier} must end in .ts`;
  }
  const base = resolve(root, baseDir);
  const target = resolve(base, rest);
  if (target !== base && !target.startsWith(base + sep)) {
    return `internal import ${specifier} escapes ${baseDir}/`;
  }
  if (!existsSync(target)) return `internal import ${specifier} does not resolve to a file`;
  return null;
}

/** Scans every TS file under the six roots and returns the import violations. */
export function checkImports(root: string): ImportReport[] {
  const report: ImportReport[] = [];
  for (const dir of ROOT_DIRS) {
    for (const path of walk(join(root, dir))) {
      const text = readFileSync(path, "utf8");
      const source = parse(text, { sourceType: "module", plugins: ["typescript"], errorRecovery: true });
      const fileEntry = relative(root, path);
      t.traverseFast(source, (node) => {
        const sourceEntry = sourceOf(node);
        if (!sourceEntry) return;
        const reason = checkSpecifier(sourceEntry.value, root, fileEntry);
        if (reason) {
          report.push({ path: fileEntry, line: sourceEntry.line, specifier: sourceEntry.value, reason });
        }
      });
    }
  }
  return report;
}

function main(): number {
  const root = process.cwd();
  const mode = Bun.argv.find((arg) => arg.startsWith("--mode=")) === "--mode=report" ? "report" : "error";
  const report = checkImports(root);
  for (const entry of report) {
    console.log(`${entry.path}:${entry.line} ${entry.specifier} ${entry.reason}`);
  }
  console.log(`import violations: ${report.length}`);
  return mode === "error" && report.length > 0 ? 1 : 0;
}

if (import.meta.main) process.exit(main());

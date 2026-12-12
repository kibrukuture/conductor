import { join, relative, sep } from "node:path";
import type { Node, Program } from "typescript-compiler";
import * as ts from "typescript-compiler";
import { importedPath, TEST_PATH } from "#src/capabilities/enforcement/application/trap-rules.ts";
import { PROJECT_RULES } from "#src/capabilities/enforcement/domain/project-rules.ts";
import type { CheckRule } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";

/** One import between two files of the project, and where it is written. */
interface ImportEdge {
  readonly from: string;
  readonly to: string;
  readonly line: number;
  readonly column: number;
}

const GRAB_BAG_NAMES: ReadonlySet<string> = new Set(["util", "utils", "helper", "helpers", "common", "misc", "lib"]);

function diagnosticOf(rule: CheckRule, edge: ImportEdge, detail: string): CheckDiagnostic {
  return {
    ruleId: rule.id,
    file: edge.from,
    line: edge.line,
    column: edge.column,
    message: `${rule.message}: ${detail}`,
    fixRecipe: rule.fixRecipe,
  };
}

/** Every import of one project file by another, as the compiler resolves it. */
function importEdges(program: Program, root: string, sourceFiles: readonly string[]): ImportEdge[] {
  const options = program.getCompilerOptions();
  const projectFiles = new Set(sourceFiles);
  return sourceFiles.flatMap((from) => {
    const sourceFile = program.getSourceFile(join(root, from));
    if (!sourceFile) return [];
    const edges: ImportEdge[] = [];
    const visit = (node: Node): void => {
      const pathNode = importedPath(node);
      if (pathNode && ts.isStringLiteralLike(pathNode)) {
        const target = ts.resolveModuleName(pathNode.text, sourceFile.fileName, options, ts.sys).resolvedModule;
        const to = target ? relative(root, target.resolvedFileName).split(sep).join("/") : "";
        if (projectFiles.has(to)) {
          const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          edges.push({ from, to, line: position.line + 1, column: position.character + 1 });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return edges;
  });
}

/** The capability a file belongs to, with the package it lies in, and its place inside. */
function capabilityOf(file: string): { readonly root: string; readonly place: string } | null {
  const match = /^((?:.*\/)?src\/capabilities\/[^/]+)\/(.+)$/.exec(file);
  return match?.[1] && match[2] ? { root: match[1], place: match[2] } : null;
}

function sharedRootOf(file: string): string | null {
  return /^((?:.*\/)?src\/shared)\//.exec(file)?.[1] ?? null;
}

/** Code under `src` that is not a test. */
function isShipped(file: string): boolean {
  return /(?:^|\/)src\//.test(file) && !TEST_PATH.test(file);
}

/** The rule an import breaks by where its two files lie, or null. */
function placeRule(edge: ImportEdge): CheckRule | null {
  const source = capabilityOf(edge.from);
  const target = capabilityOf(edge.to);
  if (isShipped(edge.from) && TEST_PATH.test(edge.to)) return PROJECT_RULES.testImport;
  if (source?.place.startsWith("domain/") && !edge.to.startsWith(`${source.root}/domain/`)) {
    return PROJECT_RULES.domainImport;
  }
  const isSameCapability = source !== null && source.root === target?.root;
  if (isSameCapability && source.place.startsWith("application/") && target.place.startsWith("adapters/")) {
    return PROJECT_RULES.adapterImport;
  }
  const sharedRoot = sharedRootOf(edge.from);
  if (sharedRoot && isShipped(edge.from) && !edge.to.startsWith(`${sharedRoot}/`)) return PROJECT_RULES.sharedImport;
  // The code that starts everything is in no capability and may reach inside to connect the parts.
  const isPastEntry = source !== null && target !== null && !isSameCapability && target.place !== "index.ts";
  return isPastEntry ? PROJECT_RULES.capabilityEntry : null;
}

/** Each circle once, reported at the import that closes it. */
function cycleFindings(edges: readonly ImportEdge[]): CheckDiagnostic[] {
  const edgesFrom = Map.groupBy(edges, (edge) => edge.from);
  const finished = new Set<string>();
  const openPaths: string[] = [];
  const findings: CheckDiagnostic[] = [];
  const visit = (file: string): void => {
    openPaths.push(file);
    for (const edge of edgesFrom.get(file) ?? []) {
      const startIndex = openPaths.indexOf(edge.to);
      if (startIndex >= 0) {
        const circleText = [...openPaths.slice(startIndex), edge.to].join(" -> ");
        findings.push(diagnosticOf(PROJECT_RULES.importCycle, edge, circleText));
      } else if (!finished.has(edge.to)) visit(edge.to);
    }
    openPaths.pop();
    finished.add(file);
  };
  for (const file of edgesFrom.keys()) if (!finished.has(file)) visit(file);
  return findings;
}

/** The rule a source file's path breaks by its names, or null. */
export function pathRule(file: string): CheckRule | null {
  const names = file.split("/").map((name) => name.replace(/\.(?:test\.|spec\.)?tsx?$/, ""));
  if (names.some((name) => GRAB_BAG_NAMES.has(name.toLowerCase()))) return PROJECT_RULES.grabBag;
  return /[A-Z]/.test(file) ? PROJECT_RULES.fileName : null;
}

/** Every finding that needs more than one file, or only a file's path. */
export function scanProject(program: Program, root: string, sourceFiles: readonly string[]): CheckDiagnostic[] {
  const edges = importEdges(program, root, sourceFiles);
  const placeFindings = edges.flatMap((edge) => {
    const broken = placeRule(edge);
    return broken ? [diagnosticOf(broken, edge, edge.to)] : [];
  });
  const nameFindings = sourceFiles.flatMap((file) => {
    const broken = pathRule(file);
    return broken ? [diagnosticOf(broken, { from: file, to: file, line: 1, column: 1 }, file)] : [];
  });
  return [...nameFindings, ...placeFindings, ...cycleFindings(edges)];
}

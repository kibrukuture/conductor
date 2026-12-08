import { parse } from "@babel/parser";
import type * as t from "@babel/types";

/**
 * A file is a grab bag when it exports several unrelated concepts. This reads
 * the module graph inside one file: two exported declarations belong to the
 * same concept when one refers to the other, directly or through helpers.
 * A large file with one exported concept and its private helpers is cohesive.
 */

interface Declaration {
  readonly name: string;
  readonly exported: boolean;
  readonly node: t.Node;
}

interface ExportedConcept {
  readonly name: string;
  readonly members: readonly string[];
}

function isNode(input: unknown): input is t.Node {
  if (typeof input !== "object" || input === null) return false;
  if (!("type" in input)) return false;
  return typeof input.type === "string";
}

function declarationOf(node: t.Node): { name: string; node: t.Node } | null {
  if (
    node.type === "FunctionDeclaration" ||
    node.type === "ClassDeclaration" ||
    node.type === "TSInterfaceDeclaration" ||
    node.type === "TSTypeAliasDeclaration" ||
    node.type === "TSEnumDeclaration"
  ) {
    const id = node.id;
    return id && id.type === "Identifier" ? { name: id.name, node } : null;
  }
  if (node.type === "VariableDeclaration") {
    const first = node.declarations[0];
    return first && first.id.type === "Identifier" ? { name: first.id.name, node } : null;
  }
  return null;
}

function collectDeclarations(program: t.Program): Declaration[] {
  const found: Declaration[] = [];
  const add = (node: t.Node, exported: boolean) => {
    const field = declarationOf(node);
    if (field) found.push({ name: field.name, exported, node: field.node });
  };
  for (const statement of program.body) {
    if (statement.type === "ExportNamedDeclaration") {
      if (statement.declaration) add(statement.declaration, true);
      for (const specifier of statement.specifiers) {
        const local = specifier.type === "ExportSpecifier" ? specifier.local : null;
        if (local && local.type === "Identifier") {
          // A re-export without a local declaration is a barrel entry, not a concept body.
          const index = found.findIndex((entry) => entry.name === local.name);
          const existing = found[index];
          if (existing) found[index] = { ...existing, exported: true };
        }
      }
    } else if (statement.type === "ExportDefaultDeclaration") {
      const declaration = statement.declaration;
      if (isNode(declaration)) {
        const field = declarationOf(declaration);
        if (field) found.push({ name: field.name, exported: true, node: field.node });
        else found.push({ name: "default", exported: true, node: declaration });
      }
    } else {
      add(statement, false);
    }
  }
  return found;
}

function references(node: t.Node, names: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();
  const walk = (input: unknown) => {
    if (Array.isArray(input)) {
      for (const item of input) walk(item);
      return;
    }
    if (!isNode(input)) return;
    if (input.type === "Identifier" && names.has(input.name)) found.add(input.name);
    for (const value of Object.values(input)) {
      if (value && typeof value === "object") walk(value);
    }
  };
  walk(node);
  return found;
}

/** The exported concepts, grouped by the helper graph inside the file. */
export function exportedConcepts(source: string): ExportedConcept[] {
  const ast = parse(source, { sourceType: "module", plugins: ["typescript"], errorRecovery: true });
  const declarations = collectDeclarations(ast.program);
  const names = new Set(declarations.map((entry) => entry.name));
  const parent = new Map<string, string>();
  const find = (name: string): string => {
    const up = parent.get(name) ?? name;
    if (up === name) return name;
    const root = find(up);
    parent.set(name, root);
    return root;
  };
  const union = (a: string, b: string) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent.set(rootB, rootA);
  };
  for (const declaration of declarations) {
    for (const reference of references(declaration.node, names)) {
      if (reference !== declaration.name) union(declaration.name, reference);
    }
  }
  const groups = new Map<string, string[]>();
  for (const declaration of declarations) {
    const root = find(declaration.name);
    const members = groups.get(root) ?? [];
    members.push(declaration.name);
    groups.set(root, members);
  }
  return [...groups.entries()]
    .filter(([, members]) => declarations.some((entry) => entry.exported && members.includes(entry.name)))
    .map(([root, members]) => ({ name: root, members }));
}

export function exportedConceptCount(source: string): number {
  return exportedConcepts(source).length;
}

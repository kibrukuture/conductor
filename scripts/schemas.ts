import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parse } from "@babel/parser";
import * as t from "@babel/types";

export type SchemaRule = "z-any" | "z-unknown" | "missing-infer";

export interface SchemaViolation {
  readonly file: string;
  readonly line: number;
  readonly rule: SchemaRule;
  readonly detail: string;
}

function schemaCall(node: t.CallExpression, method: string): boolean {
  const callee = node.callee;
  if (!t.isMemberExpression(callee)) return false;
  if (!t.isIdentifier(callee.object, { name: "z" })) return false;
  return t.isIdentifier(callee.property, { name: method });
}

function exportedSchemaNames(ast: t.File): { name: string; line: number }[] {
  const names: { name: string; line: number }[] = [];
  for (const statement of ast.program.body) {
    if (!t.isExportNamedDeclaration(statement) || !t.isVariableDeclaration(statement.declaration)) continue;
    for (const declarator of statement.declaration.declarations) {
      if (!t.isIdentifier(declarator.id)) continue;
      const init = declarator.init;
      if (!init || !t.isCallExpression(init)) continue;
      const callee = init.callee;
      if (!t.isMemberExpression(callee) || !t.isIdentifier(callee.object, { name: "z" })) continue;
      names.push({ name: declarator.id.name, line: declarator.loc?.start.line ?? 1 });
    }
  }
  return names;
}

function inferredNames(ast: t.File): Set<string> {
  const names = new Set<string>();
  t.traverseFast(ast, (node) => {
    if (!t.isTSTypeReference(node) || !t.isTSQualifiedName(node.typeName)) return;
    const qualified = node.typeName;
    if (!t.isIdentifier(qualified.left, { name: "z" }) || !t.isIdentifier(qualified.right, { name: "infer" })) {
      return;
    }
    const parameter = node.typeArguments?.params[0];
    if (!parameter || !t.isTSTypeQuery(parameter)) return;
    if (t.isIdentifier(parameter.exprName)) names.add(parameter.exprName.name);
  });
  return names;
}

/** Forbids unbounded schemas and an exported schema without a derived type. */
export function scanSchemaSource(source: string, file: string): SchemaViolation[] {
  const ast = parse(source, { sourceType: "module", plugins: ["typescript"], errorRecovery: true });
  const violations: SchemaViolation[] = [];
  t.traverseFast(ast, (node) => {
    if (!t.isCallExpression(node)) return;
    if (schemaCall(node, "any")) {
      violations.push({ file, line: node.loc?.start.line ?? 1, rule: "z-any", detail: "z.any() accepts everything" });
    }
    if (schemaCall(node, "unknown")) {
      violations.push({
        file,
        line: node.loc?.start.line ?? 1,
        rule: "z-unknown",
        detail: "z.unknown() accepts everything",
      });
    }
  });
  const inferred = inferredNames(ast);
  for (const schema of exportedSchemaNames(ast)) {
    if (inferred.has(schema.name)) continue;
    violations.push({
      file,
      line: schema.line,
      rule: "missing-infer",
      detail: `${schema.name} has no z.infer type`,
    });
  }
  return violations;
}

function walk(dir: string, base: string): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".conductor") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(path, base));
    else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) found.push(relative(base, path));
  }
  return found;
}

export function scanSchemaTree(root: string): SchemaViolation[] {
  const violations: SchemaViolation[] = [];
  for (const file of walk(join(root, "src"), root)) {
    violations.push(...scanSchemaSource(readFileSync(join(root, file), "utf8"), file));
  }
  return violations;
}

function main(): number {
  const violations = scanSchemaTree(process.cwd());
  for (const entry of violations) {
    console.log(`${entry.file}:${entry.line} ${entry.rule} ${entry.detail}`);
  }
  console.log(`schema violations: ${violations.length}`);
  return violations.length > 0 ? 1 : 0;
}

if (import.meta.main) process.exit(main());

import type { Node } from "typescript-compiler";
import * as ts from "typescript-compiler";
import { isAllowedSyntax, syntaxReplacement } from "#src/capabilities/enforcement/application/allowed-syntax.ts";
import { nameRule } from "#src/capabilities/enforcement/application/name-rules.ts";
import {
  findEmptyTests,
  findSuppressions,
  findSwitchedOffTests,
} from "#src/capabilities/enforcement/application/off-switches.ts";
import { TEST_PATH, trapRule } from "#src/capabilities/enforcement/application/trap-rules.ts";
import { CHECK_RULES, type CheckRule } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";

/**
 * The syntax rules, read from the same TypeScript parser that type-checks the
 * target, so the scan and the compiler never disagree about what the code is.
 */
function scriptKindOf(file: string): ts.ScriptKind {
  return file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

/** `as const` is written as a type reference named `const`. */
function isConstType(typeNode: ts.TypeNode): boolean {
  return ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName) && typeNode.typeName.text === "const";
}

/** A function without a body that is not abstract: one line of an overload. */
function isOverload(node: Node): boolean {
  if (ts.isFunctionDeclaration(node) || ts.isConstructorDeclaration(node)) return !node.body && !isDeclared(node);
  if (ts.isMethodDeclaration(node)) {
    return !node.body && node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AbstractKeyword) !== true;
  }
  if (!ts.isMethodSignature(node)) return false;
  const memberList =
    ts.isInterfaceDeclaration(node.parent) || ts.isTypeLiteralNode(node.parent) ? node.parent.members : [];
  const first = memberList.find(
    (member) => ts.isMethodSignature(member) && member.name.getText() === node.name.getText(),
  );
  return first !== node;
}

/** `declare function` has no body either; the declare rule reports it. */
function isDeclared(node: Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword) === true
  );
}

function mentions(node: Node, name: string): boolean {
  if (ts.isIdentifier(node) && node.text === name) return true;
  return ts.forEachChild(node, (child) => mentions(child, name)) === true;
}

/** A function's type parameter that none of its parameters uses: only the caller decides what it is. */
function isCallerChosen(declaration: ts.TypeParameterDeclaration): boolean {
  const owner = declaration.parent;
  if (!ts.isFunctionLike(owner)) return false;
  return !owner.parameters.some((parameter) => parameter.type && mentions(parameter.type, declaration.name.text));
}

function isVagueType(node: Node): boolean {
  if (node.kind === ts.SyntaxKind.ObjectKeyword) return true;
  if (ts.isTypeLiteralNode(node)) return node.members.length === 0;
  if (!ts.isTypeReferenceNode(node) || !ts.isIdentifier(node.typeName)) return false;
  return node.typeName.text === "Object" || node.typeName.text === "Function";
}

/** The rule on types a node breaks, or null. */
function typeRuleOf(node: Node): CheckRule | null {
  if (ts.isAsExpression(node)) return isConstType(node.type) ? null : CHECK_RULES.as;
  if (ts.isTypeAssertionExpression(node)) return CHECK_RULES.angle;
  if (ts.isNonNullExpression(node)) return CHECK_RULES.nonNull;
  if (node.kind === ts.SyntaxKind.AnyKeyword) return CHECK_RULES.any;
  // `declare module` and `declare global` are rejected whole, as syntax.
  if (node.kind === ts.SyntaxKind.DeclareKeyword && !ts.isModuleDeclaration(node.parent)) return CHECK_RULES.declare;
  if (ts.isTypePredicateNode(node)) return CHECK_RULES.predicate;
  if (ts.isTypeParameterDeclaration(node) && isCallerChosen(node)) return CHECK_RULES.returnGeneric;
  if (isOverload(node)) return CHECK_RULES.overload;
  if (isVagueType(node)) return CHECK_RULES.vagueType;
  // `let x!: T` and `field!: T` skip the definite-assignment check the same way.
  if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) && node.exclamationToken) {
    return CHECK_RULES.nonNull;
  }
  return null;
}

/** Every syntax rule finding in one source file. `packageDir` is the folder of the package.json that covers it. */
export function scanSyntax(source: string, file: string, packageDir = ""): CheckDiagnostic[] {
  return scanSource(
    ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindOf(file)),
    file,
    packageDir,
  );
}

/** The same for a file the compiler has read already. */
export function scanSource(sourceFile: ts.SourceFile, file: string, packageDir: string): CheckDiagnostic[] {
  const findings: CheckDiagnostic[] = [];
  const isTest = TEST_PATH.test(file);
  const visit = (node: Node, isInsideRejected: boolean): void => {
    const namedRule = typeRuleOf(node) ?? trapRule(node, file, packageDir) ?? (isTest ? null : nameRule(node, file));
    // Missing from the list. One rejected construct is one finding; its parts are not listed again.
    const isMissing = !namedRule && !isInsideRejected && !isAllowedSyntax(node);
    const broken = isMissing ? { ...CHECK_RULES.syntax, ...syntaxReplacement(node) } : namedRule;
    if (broken) {
      const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      findings.push({
        ruleId: broken.id,
        file,
        line: position.line + 1,
        column: position.character + 1,
        message: ts.isIdentifier(node) && !isMissing ? `${broken.message}: "${node.text}"` : broken.message,
        fixRecipe: broken.fixRecipe,
      });
    }
    ts.forEachChild(node, (child) => visit(child, isInsideRejected || isMissing));
  };
  visit(sourceFile, false);
  const textFindings = [
    ...findSuppressions(sourceFile),
    ...findSwitchedOffTests(sourceFile),
    ...findEmptyTests(sourceFile),
  ];
  for (const { rule, offset } of textFindings) {
    const position = sourceFile.getLineAndCharacterOfPosition(offset);
    findings.push({
      ruleId: rule.id,
      file,
      line: position.line + 1,
      column: position.character + 1,
      message: rule.message,
      fixRecipe: rule.fixRecipe,
    });
  }
  return findings;
}

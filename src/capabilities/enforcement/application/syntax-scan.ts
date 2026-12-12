import type { Node } from "typescript-compiler";
import * as ts from "typescript-compiler";
import { isAllowedSyntax, syntaxReplacement } from "#src/capabilities/enforcement/application/allowed-syntax.ts";
import { CHECK_RULES, type CheckRule } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";

/**
 * The syntax rules, read from the same TypeScript parser that type-checks the
 * target, so the scan and the compiler never disagree about what the code is.
 */
const DIRECTIVE_LINE = /^\s*(?:\/\/\/?|\/\*+|\*+)?\s*@ts-(ignore|expect-error|nocheck)\b/;

function scriptKindOf(file: string): ts.ScriptKind {
  return file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

/** `as const` is written as a type reference named `const`. */
function isConstType(typeNode: ts.TypeNode): boolean {
  return ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName) && typeNode.typeName.text === "const";
}

/** The rule a node breaks, or null. */
function ruleOf(node: Node): CheckRule | null {
  if (ts.isAsExpression(node)) return isConstType(node.type) ? null : CHECK_RULES.as;
  if (ts.isTypeAssertionExpression(node)) return CHECK_RULES.angle;
  if (ts.isNonNullExpression(node)) return CHECK_RULES.nonNull;
  if (node.kind === ts.SyntaxKind.AnyKeyword) return CHECK_RULES.any;
  // `let x!: T` and `field!: T` skip the definite-assignment check the same way.
  if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) && node.exclamationToken) {
    return CHECK_RULES.nonNull;
  }
  return null;
}

function directiveFindings(sourceFile: ts.SourceFile, file: string): CheckDiagnostic[] {
  const findings: CheckDiagnostic[] = [];
  const commentCursor = ts.createScanner(ts.ScriptTarget.Latest, false, sourceFile.languageVariant, sourceFile.text);
  for (let token = commentCursor.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = commentCursor.scan()) {
    if (token !== ts.SyntaxKind.SingleLineCommentTrivia && token !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
    const commentOffset = commentCursor.getTokenStart();
    const lines = commentCursor.getTokenText().split("\n");
    lines.forEach((text, offset) => {
      if (!DIRECTIVE_LINE.test(text)) return;
      const position = sourceFile.getLineAndCharacterOfPosition(commentOffset);
      findings.push({
        ruleId: CHECK_RULES.tsDirective.id,
        file,
        line: position.line + 1 + offset,
        column: offset === 0 ? position.character + 1 : 1,
        message: CHECK_RULES.tsDirective.message,
        fixRecipe: CHECK_RULES.tsDirective.fixRecipe,
      });
    });
  }
  return findings;
}

/** Every syntax rule finding in one source file. */
export function scanSyntax(source: string, file: string): CheckDiagnostic[] {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindOf(file));
  const findings: CheckDiagnostic[] = [];
  const visit = (node: Node, isInsideRejected: boolean): void => {
    const namedRule = ruleOf(node);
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
        message: broken.message,
        fixRecipe: broken.fixRecipe,
      });
    }
    ts.forEachChild(node, (child) => visit(child, isInsideRejected || isMissing));
  };
  visit(sourceFile, false);
  findings.push(...directiveFindings(sourceFile, file));
  return findings;
}

/**
 * The compiler settings of every project. Conductor checks with them and writes
 * them into each project's tsconfig.json, so an editor says what the check says.
 * What a project's own tsconfig.json holds is never read.
 */
export const COMPILER_OPTIONS = {
  target: "ESNext",
  module: "Preserve",
  moduleResolution: "bundler",
  moduleDetection: "force",
  jsx: "react-jsx",
  types: ["bun"],
  allowImportingTsExtensions: true,
  verbatimModuleSyntax: true,
  erasableSyntaxOnly: true,
  noUncheckedSideEffectImports: true,
  strict: true,
  exactOptionalPropertyTypes: true,
  noPropertyAccessFromIndexSignature: true,
  noUncheckedIndexedAccess: true,
  noImplicitOverride: true,
  noFallthroughCasesInSwitch: true,
  noImplicitReturns: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  allowUnreachableCode: false,
  allowUnusedLabels: false,
  strictBuiltinIteratorReturn: true,
  allowJs: false,
  checkJs: false,
  skipLibCheck: true,
  noEmit: true,
} as const;

/** What only exists in a browser is known only in a project with a page: elsewhere a forgotten `name` would pass. */
export function libsFor(files: readonly string[]): readonly string[] {
  const hasPage = files.some((file) => /\.tsx$|(?:^|\/)index\.html$/.test(file));
  return hasPage ? ["ESNext", "DOM", "DOM.Iterable"] : ["ESNext"];
}

/**
 * The TypeScript that a caller of `createSiteScanner` supplies. TypeScript 5.4
 * to 6 has one namespace. TypeScript 7.1 and later split it over
 * `typescript/ast`, `typescript/sync`, and a compiler process that answers each
 * question.
 *
 * These types are in the published declarations, so they are structural and
 * import nothing from `typescript`: a type such as `TS.Program` is an error
 * where TypeScript 7 is installed.
 */

/** The node tests that both compilers export under one name. */
export type SharedNodeTest =
  | 'canHaveModifiers'
  | 'isArrayLiteralExpression'
  | 'isArrowFunction'
  | 'isAsExpression'
  | 'isBindingElement'
  | 'isBlock'
  | 'isCallExpression'
  | 'isClassDeclaration'
  | 'isClassExpression'
  | 'isComputedPropertyName'
  | 'isElementAccessExpression'
  | 'isExportAssignment'
  | 'isExportDeclaration'
  | 'isFunctionDeclaration'
  | 'isFunctionExpression'
  | 'isIdentifier'
  | 'isImportDeclaration'
  | 'isNamedExports'
  | 'isNamedImports'
  | 'isNewExpression'
  | 'isNonNullExpression'
  | 'isNoSubstitutionTemplateLiteral'
  | 'isObjectLiteralExpression'
  | 'isParenthesizedExpression'
  | 'isPrivateIdentifier'
  | 'isPropertyAccessExpression'
  | 'isPropertyAssignment'
  | 'isPropertyDeclaration'
  | 'isReturnStatement'
  | 'isSatisfiesExpression'
  | 'isShorthandPropertyAssignment'
  | 'isSpreadAssignment'
  | 'isStringLiteral'
  | 'isTaggedTemplateExpression'
  | 'isVariableDeclaration'
  | 'isVariableStatement'

/** What TypeScript 7 names otherwise, or has as a method of the node. */
export type NamespaceOnly =
  'forEachChild' | 'getModifiers' | 'isClassLike' | 'isParameter' | 'isStringLiteralLike' | 'isTypeAssertionExpression'

/** Any function, whatever it takes. */
type AnyFunction = (...args: never[]) => unknown

type NodeTests = { readonly [Name in SharedNodeTest]: AnyFunction }

/** The namespace of TypeScript 5.4 to 6: `import ts from 'typescript'`. */
export type TypeScriptNamespace = NodeTests & {
  readonly [Name in NamespaceOnly | 'createSourceFile']: AnyFunction
} & { readonly [Name in 'NodeFlags' | 'SymbolFlags' | 'SyntaxKind' | 'TypeFlags']: object }

/** The compiler API of TypeScript 7.1 and later. */
export interface TypeScript7Api {
  /** `import * as ast from 'typescript/ast'` */
  readonly ast: NodeTests & {
    readonly [
      Name in 'isClassLikeDeclaration' | 'isParameterDeclaration' | 'isStringLiteralLikeNode' | 'isTypeAssertion'
    ]: AnyFunction
  } & { readonly [Name in 'NodeFlags' | 'SyntaxKind']: object }
  /** `import * as sync from 'typescript/sync'` */
  readonly sync: { readonly [Name in 'SymbolFlags' | 'TypeFlags']: object }
  /** `new sync.API()`, the compiler process. The caller closes it. */
  readonly api: { createSourceFile(fileName: string, sourceText: string): RetainedFile }
}

interface RetainedFile {
  readonly sourceFile: object
  dispose(): void
}

/** The TypeScript that `createSiteFinder` and `createSiteScanner` read source with. */
export type TypeScriptApi = TypeScriptNamespace | TypeScript7Api

/** A program of TypeScript 5.4 to 6: `ts.createProgram(...)`. */
export interface TypeScriptProgram {
  getSourceFile(fileName: string): object | undefined
  getSourceFiles(): readonly object[]
  getTypeChecker(): object
  isSourceFileDefaultLibrary(file: never): boolean
}

/** A project of a TypeScript 7 snapshot: `snapshot.getProject(program.id)`. */
export interface TypeScript7Project {
  readonly checker: object
  readonly program: {
    getSourceFile(fileName: string): object | undefined
    getSourceFileNames(): readonly string[]
    isSourceFileDefaultLibrary(file: never): boolean
  }
}

/** What a type-aware scan reads, from the same TypeScript as the `TypeScriptApi` it goes with. */
export type TypeScriptTypes = TypeScriptProgram | TypeScript7Project

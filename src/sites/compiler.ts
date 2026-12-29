/**
 * Gives the site walker both TypeScript APIs in the shape of TypeScript 5. Every
 * difference between the two is in this module.
 */
// A default import, not `* as TS`: under Node's ESM resolution a namespace
// import of a CommonJS module has a synthetic `default` property.
import type TS from 'typescript'

import type {
  NamespaceOnly,
  SharedNodeTest,
  TypeScript7Api,
  TypeScript7Project,
  TypeScriptApi,
  TypeScriptTypes,
} from './typescript-api.ts'

/** The syntax API of both compilers, under the names of the TypeScript 5 namespace. */
export type Syntax = Pick<
  typeof TS,
  SharedNodeTest | NamespaceOnly | 'NodeFlags' | 'SymbolFlags' | 'SyntaxKind' | 'TypeFlags'
>

/** The checker methods with one name and one meaning in both compilers. */
type Checker = Pick<
  TS.TypeChecker,
  | 'getAliasedSymbol'
  | 'getApparentType'
  | 'getBaseConstraintOfType'
  | 'getBaseTypes'
  | 'getExportsOfModule'
  | 'getNonNullableType'
  | 'getPropertyOfType'
  | 'getSymbolAtLocation'
  | 'getTypeAtLocation'
  | 'getTypeOfSymbol'
  | 'getTypeOfSymbolAtLocation'
>

/** A program and its checker. */
export interface CheckedProgram {
  readonly checker: Checker
  getSourceFile(fileName: string): TS.SourceFile | undefined
  getSourceFiles(): readonly TS.SourceFile[]
  isSourceFileDefaultLibrary(file: TS.SourceFile): boolean
  declarationsOf(symbol: TS.Symbol): readonly TS.Declaration[]
  aliasSymbolOf(type: TS.Type): TS.Symbol | undefined
  /** The members of a union type; undefined for any other type. */
  unionMembers(type: TS.Type): readonly TS.Type[] | undefined
  /** The members of an intersection type; undefined for any other type. */
  intersectionMembers(type: TS.Type): readonly TS.Type[] | undefined
  /** The text of a string literal type; undefined for any other type. */
  stringLiteralOf(type: TS.Type): string | undefined
  /**
   * The class or interface that a type is, or is a reference to. Only these
   * have base types: a tuple is also a reference, and asking the checker for
   * its base types throws.
   */
  classOf(type: TS.Type): TS.InterfaceType | undefined
}

export interface Compiler {
  readonly ts: Syntax
  /** Parses a file by its text alone, with parent links. */
  parse(fileName: string, sourceText: string): TS.SourceFile
  /** Present when the caller gave a program. */
  readonly program: CheckedProgram | undefined
}

/** Reads either compiler through one interface. */
export function compilerOf(typescript: TypeScriptApi, types?: TypeScriptTypes): Compiler {
  if ('ast' in typescript) {
    return typeScript7(typescript, types as TypeScript7Project | undefined)
  }
  if (!('createSourceFile' in typescript)) {
    throw new TypeError(
      'This `typescript` has no compiler API at its root. From TypeScript 7.1 on, pass `{ ast, sync, api }`: ' +
        'the modules `typescript/ast` and `typescript/sync`, and a `new sync.API()`'
    )
  }
  return typeScript5(typescript as unknown as typeof TS, types as TS.Program | undefined)
}

function typeScript5(ts: typeof TS, program: TS.Program | undefined): Compiler {
  return {
    ts,
    parse: (fileName, sourceText) => ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true),
    program: program && {
      checker: program.getTypeChecker(),
      getSourceFile: fileName => program.getSourceFile(fileName),
      getSourceFiles: () => program.getSourceFiles(),
      isSourceFileDefaultLibrary: file => program.isSourceFileDefaultLibrary(file),
      declarationsOf: symbol => symbol.declarations ?? [],
      aliasSymbolOf: type => type.aliasSymbol,
      unionMembers: type => (type.isUnion() ? type.types : undefined),
      intersectionMembers: type => (type.isIntersection() ? type.types : undefined),
      stringLiteralOf: type => (type.isStringLiteral() ? type.value : undefined),
      classOf: type => {
        if ((type.flags & ts.TypeFlags.Object) === 0) {
          return undefined
        }
        const isReference = ((type as TS.ObjectType).objectFlags & ts.ObjectFlags.Reference) !== 0
        const declared = isReference ? (type as TS.TypeReference).target : type
        return declared.isClassOrInterface() ? declared : undefined
      },
    },
  }
}

/** The members of a TypeScript 7 node, symbol, and type that TypeScript 5 has under another name. */
interface Node7 {
  forEachChild<T>(visitor: (node: TS.Node) => T | undefined): T | undefined
  getModifiers(): readonly TS.Modifier[] | undefined
}
interface Symbol7 {
  readonly declarations: readonly { resolve(): TS.Declaration | undefined }[]
}
interface Type7 {
  getAliasSymbol(): TS.Symbol | undefined
  isClassOrInterface(): boolean
  isIntersectionType(): boolean
  isStringLiteralType(): boolean
  isTypeReference(): boolean
  isUnionType(): boolean
  /** On a type reference. */
  getTarget(): Type7
  /** On a union or an intersection. */
  getTypes(): readonly TS.Type[]
  /** On a literal type. */
  readonly value: string
}

/**
 * TypeScript 7 nodes, symbols, and types stand in for those of TypeScript 5:
 * the walker reads only the members that both have. One object stands for each
 * of them, so identity holds here too.
 */
function typeScript7({ ast, sync, api }: TypeScript7Api, project: TypeScript7Project | undefined): Compiler {
  const shared = ast as unknown as Pick<typeof TS, SharedNodeTest | 'NodeFlags' | 'SyntaxKind'>
  const { SymbolFlags, TypeFlags } = sync as unknown as Pick<typeof TS, 'SymbolFlags' | 'TypeFlags'>
  const ts: Syntax = {
    ...shared,
    SymbolFlags,
    TypeFlags,
    // TypeScript 5 has another node for the hole of an array pattern, as in `const [, x] = pair`.
    isBindingElement: (node: TS.Node): node is TS.BindingElement =>
      shared.isBindingElement(node) && (node.name as TS.BindingName | undefined) !== undefined,
    forEachChild: (node, visitor) => (node as unknown as Node7).forEachChild(visitor),
    getModifiers: node => (node as unknown as Node7).getModifiers(),
    isClassLike: ast.isClassLikeDeclaration as unknown as typeof TS.isClassLike,
    isParameter: ast.isParameterDeclaration as unknown as typeof TS.isParameter,
    isStringLiteralLike: ast.isStringLiteralLikeNode as unknown as typeof TS.isStringLiteralLike,
    isTypeAssertionExpression: ast.isTypeAssertion as unknown as typeof TS.isTypeAssertionExpression,
  }
  const program = project?.program
  const typeOf = (type: TS.Type): Type7 => type as unknown as Type7
  return {
    ts,
    parse: (fileName, sourceText) => {
      // The syntax tree is on this side; the lease only keeps the compiler's own copy.
      const file = api.createSourceFile(fileName, sourceText)
      file.dispose()
      return file.sourceFile as TS.SourceFile
    },
    program: program && {
      checker: project!.checker as Checker,
      getSourceFile: fileName => program.getSourceFile(fileName) as TS.SourceFile | undefined,
      getSourceFiles: () => program.getSourceFileNames().map(name => program.getSourceFile(name) as TS.SourceFile),
      isSourceFileDefaultLibrary: file => program.isSourceFileDefaultLibrary(file as never),
      declarationsOf: symbol =>
        (symbol as unknown as Symbol7).declarations.flatMap(declaration => declaration.resolve() ?? []),
      aliasSymbolOf: type => typeOf(type).getAliasSymbol(),
      unionMembers: type => (typeOf(type).isUnionType() ? typeOf(type).getTypes() : undefined),
      intersectionMembers: type => (typeOf(type).isIntersectionType() ? typeOf(type).getTypes() : undefined),
      stringLiteralOf: type => (typeOf(type).isStringLiteralType() ? typeOf(type).value : undefined),
      classOf: type => {
        const declared = typeOf(type).isTypeReference() ? typeOf(type).getTarget() : typeOf(type)
        return declared.isClassOrInterface() ? (declared as unknown as TS.InterfaceType) : undefined
      },
    },
  }
}

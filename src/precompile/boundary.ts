/**
 * Finds, while a precompiled build reads each module, the code the precompiled
 * runtime would refuse when it runs: a DTO class on one side of the plugin's
 * `dtos` patterns whose base class is on the other, an evaluating engine method
 * called on a precompiled engine, and an option a precompiled class does not
 * take. The runtime throws the same messages (`src/precompiled/limits.ts`), but
 * only when the code runs, and the development server keeps the engine.
 *
 * Every module the build reads is parsed, and each name is followed through
 * its imports, as the bundler resolves them, to the module that makes its
 * value. A value is made by the runtime when that module is one the build
 * points at the runtime. A name the source cannot follow, such as a parameter,
 * is left alone, so the check reports only what will throw.
 */
// A default import, as `src/sites/index.ts` explains.
import type TS from 'typescript'

import {
  bareName,
  ENGINE_ONLY_METHODS,
  engineOnlyMessage,
  engineOutsideMessage,
  noColumnsMessage,
  PRECOMPILED_OPTIONS,
  RESERVED_CALL_ENV,
  reservedEnvMessage,
  unsupportedOptionMessage,
} from '../precompiled/limits.ts'

/** Who makes a value: the precompiled runtime, or the engine. */
type World = 'runtime' | 'engine'

interface Value {
  kind: 'engine' | 'engine-class' | 'dto' | 'factory'
  world: World
}

/** What an import specifier resolves to: an engine entry point, or a module file. */
export type Resolved = 'engine' | { file: string } | undefined

export type Resolve = (specifier: string, importer: string) => Promise<Resolved>

export interface BoundaryProblem {
  line: number
  column: number
  message: string
}

type Binding = { local: string } | { specifier: string; name: string } | { expression: TS.Expression }

interface Facts {
  code: string
  source: TS.SourceFile
  imports: Map<string, { specifier: string; name: string }>
  exports: Map<string, Binding>
  stars: string[]
  declarations: Map<string, TS.Node>
  /** Names some inner scope declares, which a use inside the module may mean instead of the top-level one. */
  nested: Set<string>
}

/** The engine entries' exports a module can build DTOs with. */
const ENGINE_EXPORTS: Readonly<Record<string, Value['kind']>> = { r4: 'engine', FhirPathEngine: 'engine-class' }

export class BoundaryCheck {
  readonly ts: typeof TS
  private readonly matched: (file: string) => boolean
  private readonly read: (file: string) => string | undefined
  private readonly facts = new Map<string, Facts>()

  /**
   * @param matched whether the build points a file at the runtime.
   * @param read a project file's source, or `undefined` for a file the check does not follow.
   */
  constructor(ts: typeof TS, matched: (file: string) => boolean, read: (file: string) => string | undefined) {
    this.ts = ts
    this.matched = matched
    this.read = read
  }

  /** The problems in one module, which the build reads with `code` as its source. */
  async check(file: string, code: string, resolve: Resolve): Promise<BoundaryProblem[]> {
    const ts = this.ts
    const facts = this.parse(file, code)
    const world = this.worldOf(file)
    const scope = new Scope(this, resolve)
    const problems: BoundaryProblem[] = []
    const report = (node: TS.Node, message: string): void => {
      const { line, character } = facts.source.getLineAndCharacterOfPosition(node.getStart(facts.source))
      problems.push({ line: line + 1, column: character + 1, message })
    }
    const checkOptions = (node: TS.Expression | undefined): void => {
      const options = node === undefined ? undefined : unwrap(ts, node)
      if (options === undefined || !ts.isObjectLiteralExpression(options)) {
        return
      }
      for (const property of options.properties) {
        const key = property.name === undefined ? undefined : propertyName(ts, property.name)
        if (key === undefined) {
          continue
        }
        if (!PRECOMPILED_OPTIONS.has(key)) {
          report(property, unsupportedOptionMessage(key))
        } else if (key === 'env' && ts.isPropertyAssignment(property)) {
          const env = unwrap(ts, property.initializer)
          for (const entry of ts.isObjectLiteralExpression(env) ? env.properties : []) {
            const name = entry.name === undefined ? undefined : propertyName(ts, entry.name)
            if (name !== undefined && RESERVED_CALL_ENV.has(bareName(name))) {
              report(entry, reservedEnvMessage(bareName(name)))
            }
          }
        }
      }
    }
    const visit = async (node: TS.Node): Promise<void> => {
      const base = ts.isClassLike(node) ? extendsOf(ts, node) : undefined
      if (base !== undefined && ts.isClassLike(node)) {
        const value = await scope.expression(file, base)
        if (value?.kind === 'dto' && value.world !== world) {
          const name = classNameOf(ts, node)
          report(base, world === 'runtime' ? engineOutsideMessage(name) : noColumnsMessage(name))
        }
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text
        const receiver = await scope.expression(file, node.expression.expression)
        if (receiver?.world === 'runtime' && receiver.kind === 'engine') {
          if (ENGINE_ONLY_METHODS.includes(method)) {
            report(node, engineOnlyMessage(`${method}()`))
          } else if (method === 'project') {
            const columns = node.arguments[1] === undefined ? undefined : unwrap(ts, node.arguments[1])
            if (
              columns !== undefined &&
              (ts.isArrayLiteralExpression(columns) || ts.isObjectLiteralExpression(columns))
            ) {
              report(node, engineOnlyMessage('project() with columns'))
            } else {
              checkOptions(node.arguments[2])
            }
          }
        } else if (receiver?.world === 'runtime' && receiver.kind === 'dto' && method === 'from') {
          checkOptions(node.arguments[1])
        }
      }
      const children: TS.Node[] = []
      ts.forEachChild(node, child => void children.push(child))
      for (const child of children) {
        await visit(child)
      }
    }
    await visit(facts.source)
    return problems
  }

  worldOf(file: string): World {
    return this.matched(file) ? 'runtime' : 'engine'
  }

  /** The module's imports, exports, and top-level declarations; `undefined` for a file the check does not follow. */
  factsOf(file: string): Facts | undefined {
    const code = this.read(file)
    return code === undefined ? undefined : this.parse(file, code)
  }

  /** Parsed once for each text the file has, so a watch run reads a changed file again. */
  private parse(file: string, code: string): Facts {
    const cached = this.facts.get(file)
    if (cached?.code === code) {
      return cached
    }
    const ts = this.ts
    const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true)
    const facts: Facts = {
      code,
      source,
      imports: new Map(),
      exports: new Map(),
      stars: [],
      declarations: new Map(),
      nested: new Set(),
    }
    const modifiers = (node: TS.Node): readonly TS.ModifierLike[] =>
      (ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined) ?? []
    const declare = (node: TS.Node, name: string | undefined): void => {
      if (name === undefined) {
        return
      }
      facts.declarations.set(name, node)
      const kinds = modifiers(node).map(modifier => modifier.kind)
      if (kinds.includes(ts.SyntaxKind.ExportKeyword)) {
        facts.exports.set(kinds.includes(ts.SyntaxKind.DefaultKeyword) ? 'default' : name, { local: name })
      }
    }
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const specifier = statement.moduleSpecifier.text
        const clause = statement.importClause
        if (clause === undefined || clause.isTypeOnly) {
          continue
        }
        if (clause.name !== undefined) {
          facts.imports.set(clause.name.text, { specifier, name: 'default' })
        }
        const bindings = clause.namedBindings
        if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
          facts.imports.set(bindings.name.text, { specifier, name: '*' })
        }
        for (const element of bindings !== undefined && ts.isNamedImports(bindings) ? bindings.elements : []) {
          if (!element.isTypeOnly) {
            facts.imports.set(element.name.text, { specifier, name: (element.propertyName ?? element.name).text })
          }
        }
      } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
        const specifier =
          statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier)
            ? statement.moduleSpecifier.text
            : undefined
        const clause = statement.exportClause
        if (clause === undefined) {
          if (specifier !== undefined) {
            facts.stars.push(specifier)
          }
        } else if (ts.isNamedExports(clause)) {
          // `export * as name` is not followed: a member read through it is left alone.
          for (const element of clause.elements) {
            const name = (element.propertyName ?? element.name).text
            if (!element.isTypeOnly) {
              facts.exports.set(element.name.text, specifier === undefined ? { local: name } : { specifier, name })
            }
          }
        }
      } else if (ts.isExportAssignment(statement) && statement.isExportEquals !== true) {
        facts.exports.set('default', { expression: statement.expression })
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) {
            declare(declaration, declaration.name.text)
            const kinds = modifiers(statement).map(modifier => modifier.kind)
            if (kinds.includes(ts.SyntaxKind.ExportKeyword)) {
              facts.exports.set(declaration.name.text, { local: declaration.name.text })
            }
          }
        }
      } else if (ts.isClassDeclaration(statement) || ts.isFunctionDeclaration(statement)) {
        declare(statement, statement.name?.text)
      }
    }
    const collectNested = (node: TS.Node): void => {
      const topLevel =
        node.parent === source ||
        (ts.isVariableDeclaration(node) && node.parent.parent.parent === source) ||
        ts.isImportClause(node) ||
        ts.isImportSpecifier(node) ||
        ts.isNamespaceImport(node)
      if (
        !topLevel &&
        'name' in node &&
        (ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isBindingElement(node))
      ) {
        bindingNames(ts, node.name, facts.nested)
      } else if (
        !topLevel &&
        (ts.isFunctionDeclaration(node) ||
          ts.isClassDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isClassExpression(node)) &&
        node.name !== undefined
      ) {
        facts.nested.add(node.name.text)
      }
      ts.forEachChild(node, collectNested)
    }
    collectNested(source)
    this.facts.set(file, facts)
    return facts
  }
}

/** Follows names for one module's check. Each answer is kept for the check, and a cycle answers `undefined`. */
class Scope {
  private readonly answers = new Map<string, Value | undefined>()
  private readonly pending = new Set<string>()

  private readonly check: BoundaryCheck
  private readonly resolve: Resolve

  constructor(check: BoundaryCheck, resolve: Resolve) {
    this.check = check
    this.resolve = resolve
  }

  /** The value an expression in `file` makes, when the source shows it. */
  async expression(file: string, node: TS.Expression): Promise<Value | undefined> {
    const ts = this.check.ts
    const expression = unwrap(ts, node)
    if (ts.isIdentifier(expression)) {
      return this.name(file, expression.text)
    }
    if (ts.isNewExpression(expression)) {
      const made = await this.expression(file, expression.expression)
      return made?.kind === 'engine-class' ? { kind: 'engine', world: made.world } : undefined
    }
    if (ts.isCallExpression(expression)) {
      const callee = unwrap(ts, expression.expression)
      if (ts.isPropertyAccessExpression(callee)) {
        const method = callee.name.text
        const receiver = await this.expression(file, callee.expression)
        if (receiver?.kind !== 'engine') {
          return undefined
        }
        if (method === 'register') {
          return receiver
        }
        return method === 'defineDto' || method === 'defineView' ? { kind: 'dto', world: receiver.world } : undefined
      }
      const factory = await this.expression(file, callee)
      return factory?.kind === 'factory' ? { kind: 'dto', world: factory.world } : undefined
    }
    if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)) {
      // A member of a namespace import: `import * as views from './views.dto.ts'`.
      const imported = this.check.factsOf(file)?.imports.get(expression.expression.text)
      return imported?.name === '*' && !this.check.factsOf(file)?.nested.has(expression.expression.text)
        ? this.imported(file, imported.specifier, expression.name.text)
        : undefined
    }
    if (ts.isClassExpression(expression)) {
      return this.classValue(file, expression)
    }
    if (ts.isArrowFunction(expression) || ts.isFunctionExpression(expression)) {
      return this.factoryValue(file, expression)
    }
    return undefined
  }

  /** A name used in `file`, unless an inner scope of the module may declare it too. */
  private async name(file: string, name: string): Promise<Value | undefined> {
    const facts = this.check.factsOf(file)
    if (facts === undefined || facts.nested.has(name)) {
      return undefined
    }
    return this.topLevel(file, name)
  }

  private topLevel(file: string, name: string): Promise<Value | undefined> {
    return this.once(`${file}\0${name}`, () => this.topLevelValue(file, name))
  }

  private async topLevelValue(file: string, name: string): Promise<Value | undefined> {
    const facts = this.check.factsOf(file)
    const imported = facts?.imports.get(name)
    if (imported !== undefined) {
      return this.imported(file, imported.specifier, imported.name)
    }
    const declaration = facts?.declarations.get(name)
    if (declaration === undefined) {
      return undefined
    }
    const ts = this.check.ts
    if (ts.isVariableDeclaration(declaration)) {
      return declaration.initializer === undefined ? undefined : this.expression(file, declaration.initializer)
    }
    if (ts.isClassDeclaration(declaration)) {
      return this.classValue(file, declaration)
    }
    return ts.isFunctionDeclaration(declaration) ? this.factoryValue(file, declaration) : undefined
  }

  private async imported(file: string, specifier: string, name: string): Promise<Value | undefined> {
    const resolved = await this.resolve(specifier, file)
    if (resolved === 'engine') {
      const kind = ENGINE_EXPORTS[name]
      // An engine entry gives the runtime only to a module the build points at it.
      return kind === undefined ? undefined : { kind, world: this.check.worldOf(file) }
    }
    return resolved === undefined || name === '*' ? undefined : this.exported(resolved.file, name)
  }

  private exported(file: string, name: string): Promise<Value | undefined> {
    return this.once(`${file}\0export\0${name}`, () => this.exportedValue(file, name))
  }

  /** Each name is followed once per check; a name met again while it is followed is a cycle, and gives nothing. */
  private async once(key: string, compute: () => Promise<Value | undefined>): Promise<Value | undefined> {
    if (this.answers.has(key) || this.pending.has(key)) {
      return this.answers.get(key)
    }
    this.pending.add(key)
    const value = await compute()
    this.pending.delete(key)
    this.answers.set(key, value)
    return value
  }

  private async exportedValue(file: string, name: string): Promise<Value | undefined> {
    const facts = this.check.factsOf(file)
    const binding = facts?.exports.get(name)
    if (binding !== undefined) {
      if ('local' in binding) {
        return this.topLevel(file, binding.local)
      }
      return 'specifier' in binding
        ? this.imported(file, binding.specifier, binding.name)
        : this.expression(file, binding.expression)
    }
    // `export *` passes on every name but the default.
    for (const star of name === 'default' ? [] : (facts?.stars ?? [])) {
      const value = await this.imported(file, star, name)
      if (value !== undefined) {
        return value
      }
    }
    return undefined
  }

  /** A class is a DTO class when its base is one; it is made where it is declared. */
  private async classValue(file: string, node: TS.ClassLikeDeclaration): Promise<Value | undefined> {
    const base = extendsOf(this.check.ts, node)
    const value = base === undefined ? undefined : await this.expression(file, base)
    return value?.kind === 'dto' ? { kind: 'dto', world: this.check.worldOf(file) } : undefined
  }

  /** A function is a DTO factory when it declares or returns a DTO class. */
  private async factoryValue(file: string, node: TS.FunctionLikeDeclaration): Promise<Value | undefined> {
    const ts = this.check.ts
    const made: TS.Node[] = []
    const collect = (child: TS.Node): void => {
      if (ts.isClassLike(child)) {
        made.push(child)
      } else if (ts.isReturnStatement(child) && child.expression !== undefined) {
        made.push(child.expression)
      }
      ts.forEachChild(child, collect)
    }
    if (node.body !== undefined) {
      if (ts.isBlock(node.body)) {
        collect(node.body)
      } else {
        made.push(node.body)
      }
    }
    for (const child of made) {
      const value = ts.isClassLike(child)
        ? await this.classValue(file, child)
        : await this.expression(file, child as TS.Expression)
      if (value?.kind === 'dto') {
        return { kind: 'factory', world: value.world }
      }
    }
    return undefined
  }
}

function unwrap(ts: typeof TS, node: TS.Expression): TS.Expression {
  let current = node
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function extendsOf(ts: typeof TS, node: TS.ClassLikeDeclaration): TS.Expression | undefined {
  return node.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression
}

function classNameOf(ts: typeof TS, node: TS.ClassLikeDeclaration): string {
  if (node.name !== undefined) {
    return node.name.text
  }
  return ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name) ? node.parent.name.text : 'A class'
}

function propertyName(ts: typeof TS, name: TS.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) {
    return name.text
  }
  return ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression) ? name.expression.text : undefined
}

function bindingNames(ts: typeof TS, name: TS.BindingName, into: Set<string>): void {
  if (ts.isIdentifier(name)) {
    into.add(name.text)
    return
  }
  for (const element of name.elements) {
    if (!ts.isOmittedExpression(element)) {
      bindingNames(ts, element.name, into)
    }
  }
}

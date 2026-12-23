import { childNodes, COLUMN_FUNCTIONS, type NameTable, overlaid, recordTable } from '../engine/context.ts'
import type { AstNode } from '../parser/ast.ts'
import { parse } from '../parser/parser.ts'
import { LOGIC_OPERATORS } from '../values/shared-rules.ts'
import type { Declaration, DeclaredFunction } from './analyze.ts'

/**
 * The name of a function that a call to the first declaration of `name` always
 * reaches while that function is already running, so the call throws whatever
 * the data. Undefined when some data may end the recursion. `functions` is the
 * caller's table, and each body's own functions lie over its caller's, as in
 * `bodyContext`. An overloaded name is not followed from a body, because the
 * focus selects the declaration.
 */
export function certainRecursion(
  name: string,
  functions: NameTable<DeclaredFunction>,
  running: readonly Declaration[] = []
): string | undefined {
  const [first, ...others] = declarations(functions, name)
  if (first === undefined || (running.length > 0 && others.length > 0)) {
    return undefined
  }
  if (running.includes(first)) {
    return name
  }
  const inBody = overlaid(functions, columnFunctions(first))
  for (const called of certainCalls(bodyOf(first.expression))) {
    const repeated = certainRecursion(called, inBody, [...running, first])
    if (repeated !== undefined) {
      return repeated
    }
  }
  return undefined
}

/** The declarations of a name, in the order a call tries them; one unless the name is overloaded. */
export function declarations(functions: NameTable<DeclaredFunction>, name: string): readonly Declaration[] {
  const declared = functions.get(name)
  return declared === undefined ? [] : 'overloads' in declared ? declared.overloads : [declared]
}

/** The functions a DTO column's body calls, over its caller's; undefined for any other function. */
export function columnFunctions({ [COLUMN_FUNCTIONS]: own }: Declaration): NameTable<DeclaredFunction> | undefined {
  return own && recordTable(own)
}

/**
 * The names a node calls whenever it runs. The evaluator may skip a function
 * argument, the right operand of a logic operator (`LOGIC_OPERATORS`), and the
 * elements of an instance selector, which an empty focus does not build.
 */
function certainCalls(node: AstNode | undefined): string[] {
  if (node === undefined || node.kind === 'instance') {
    return []
  }
  if (node.kind === 'call') {
    return [node.name]
  }
  if (node.kind === 'binary' && LOGIC_OPERATORS.has(node.operator)) {
    return certainCalls(node.left)
  }
  return childNodes(node).flatMap(certainCalls)
}

/** An expression function's body, given as text or compiled; undefined for any other value, or text that does not parse. */
export function bodyOf(expression: unknown): AstNode | undefined {
  const { ast, source } =
    typeof expression === 'string'
      ? { source: expression }
      : ((expression ?? {}) as { ast?: AstNode; source?: unknown })
  if (ast !== undefined || typeof source !== 'string') {
    return ast
  }
  try {
    return parse(source)
  } catch {
    return undefined
  }
}

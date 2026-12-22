import { childNodes, COLUMN_FUNCTIONS } from '../engine/context.ts'
import { logicOperators } from '../engine/operators/logic.ts'
import type { AstNode } from '../parser/ast.ts'
import { parse } from '../parser/parser.ts'
import type { DeclaredFunction, SingleDeclaredFunction } from './analyze.ts'

/**
 * The name of a function that a call to `declared` always reaches while that
 * function is already running, so the call throws whatever the data. Undefined
 * when some data may end the recursion. `functions` finds a function as the
 * caller sees it; a DTO column's body reads its own table first, as
 * `bodyContext` lays it. An overloaded name is not followed, because the focus
 * selects the declaration.
 */
export function certainRecursion(
  name: string,
  declared: SingleDeclaredFunction,
  functions: (name: string) => DeclaredFunction | undefined,
  running: readonly SingleDeclaredFunction[] = []
): string | undefined {
  if (running.includes(declared)) {
    return name
  }
  const own = (declared as { [COLUMN_FUNCTIONS]?: Record<string, DeclaredFunction> })[COLUMN_FUNCTIONS]
  const inBody: typeof functions = called => own?.[called] ?? functions(called)
  for (const called of certainCalls(bodyOf(declared.expression))) {
    const entry = inBody(called)
    if (entry !== undefined && !('overloads' in entry)) {
      const repeated = certainRecursion(called, entry, inBody, [...running, declared])
      if (repeated !== undefined) {
        return repeated
      }
    }
  }
  return undefined
}

/**
 * The names a node calls whenever it runs. The evaluator may skip a function
 * argument, the right operand of a logic operator (`decidedByLeft`), and the
 * elements of an instance selector, which an empty focus does not build.
 */
function certainCalls(node: AstNode | undefined): string[] {
  if (node === undefined || node.kind === 'instance') {
    return []
  }
  if (node.kind === 'call') {
    return [node.name]
  }
  if (node.kind === 'binary' && node.operator in logicOperators) {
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

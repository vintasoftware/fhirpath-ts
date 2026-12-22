import { singleton, wrapBoolean } from '../../values/collection.ts'
import { itemMatchesType, requireKnownType } from '../type-matching.ts'
import type { TypeOperatorImpl } from './index.ts'

export const typeOperator: TypeOperatorImpl = (context, operator, operand, type) => {
  if (operator === 'as') {
    requireKnownType(context, "Operator 'as'", type.parts)
  }
  const item = singleton(operand)
  if (item === undefined) {
    return []
  }
  const matches = itemMatchesType(context, item, type.parts, operator)
  if (operator === 'is') {
    return wrapBoolean(matches)
  }
  return matches ? [item] : []
}

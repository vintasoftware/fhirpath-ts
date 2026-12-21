import { FhirPathRuntimeError } from '../../errors.ts'
import { singleton, wrapBoolean } from '../../values/collection.ts'
import { isKnownTypeName, itemMatchesType } from '../type-matching.ts'
import type { TypeOperatorImpl } from './index.ts'

export const typeOperator: TypeOperatorImpl = (context, operator, operand, type) => {
  if (operator === 'as' && context.model && !isKnownTypeName(context, type.parts)) {
    throw new FhirPathRuntimeError(`Operator 'as' received an unknown type name '${type.parts.join('.')}'`)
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

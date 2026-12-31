import { join, relative, resolve } from 'node:path'

import { build } from 'vite'
import { expect, it } from 'vitest'

const SOURCE = resolve(import.meta.dirname, '..')

/**
 * The modules outside `src/precompiled` that its code imports. A precompiled
 * bundle exists to leave out the parser, the evaluator, the analyzer, and the
 * model, so a module that reaches one of them does not belong here.
 */
const SHARED = [
  'api/bundle.ts',
  'api/column-shape.ts',
  'api/parse-fhir-json.ts',
  'api/rows.ts',
  'engine/built-in-constants.ts',
  'errors.ts',
  'fhir/element-origin.ts',
  'values/decimal.ts',
  'values/declared-value.ts',
  'values/json-equality.ts',
  'values/json-numbers.ts',
  'values/numeric.ts',
  'values/quantity.ts',
  'values/shared-functions.ts',
  'values/typed-value.ts',
  'values/ucum.ts',
]

it('the precompiled runtime imports only the modules it shares with the engine', async () => {
  const modules: string[] = []
  await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [{ name: 'record-modules', moduleParsed: ({ id }) => void modules.push(relative(SOURCE, id)) }],
    build: { write: false, lib: { entry: join(SOURCE, 'precompiled/index.ts'), formats: ['es'] } },
  })
  expect(modules.filter(module => !module.startsWith('precompiled')).sort()).toEqual(SHARED)
})

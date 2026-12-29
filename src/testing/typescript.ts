/**
 * The TypeScript that the tests read source with: the lockfile's, or
 * TypeScript 7 in the `typescript-7` project of vitest.config.ts.
 */
import ts from 'typescript'
import * as ast from 'typescript-7-1/ast'
import * as sync from 'typescript-7-1/sync'

import { typeScript5, typeScript7 } from '../cli/installed-typescript.ts'

export const typescript = process.env['FHIRPATH_TEST_TYPESCRIPT'] === '7' ? typeScript7(ast, sync) : typeScript5(ts)

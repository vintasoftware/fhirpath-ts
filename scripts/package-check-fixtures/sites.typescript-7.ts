import { createSiteFinder, createSiteScanner } from 'fhirpath-ts/sites'
import ts from 'typescript'
import * as ast from 'typescript/ast'
import * as sync from 'typescript/sync'

const api = new sync.API()
createSiteFinder({ ast, sync, api })
const snapshot = api.createSnapshot({ createPrograms: [{ rootFiles: ['sites.ts'], compilerOptions: {} }] })
createSiteScanner({ ast, sync, api }, snapshot.getProject(snapshot.operation.createdPrograms[0].id))
// @ts-expect-error the root of TypeScript 7 exports only its version
createSiteFinder(ts)

import { createSiteFinder, createSiteScanner } from 'fhirpath-ts/sites'
import ts from 'typescript'

createSiteFinder(ts)
createSiteScanner(ts, ts.createProgram({ rootNames: ['sites.ts'], options: {} }))

/**
 * Converts the vendored official FHIRPath test suites (fhir-test-cases XML) to the
 * committed JSON the Vitest runner reads. Preserves groups, invalid/predicate/mode
 * attributes, and multiple outputs.
 *
 * Usage:
 *   node scripts/convert-official-tests.ts           # convert vendored XMLs
 *   node scripts/convert-official-tests.ts --fetch   # fetch master XMLs first, then convert
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { XMLParser } from 'fast-xml-parser'

import type { OfficialGroup, OfficialTest } from '../src/testing/official-harness.ts'
import {
  fetchText,
  readUpstreamManifest,
  REPO_ROOT,
  resolveContainedDir,
  resolveContainedFile,
  writePlainJson,
} from './test-corpus-utils.ts'

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  trimValues: false,
  parseTagValue: false,
  parseAttributeValue: false,
})

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) {
    return []
  }
  return Array.isArray(value) ? value : [value]
}

function textOf(node: unknown): string {
  if (typeof node === 'string') {
    return node
  }
  if (typeof node === 'object' && node !== null) {
    const text = (node as Record<string, unknown>)['#text']
    return text === undefined ? '' : String(text)
  }
  return String(node)
}

async function fetchSuite(release: 'r4' | 'r5'): Promise<void> {
  const { repo, branch } = readUpstreamManifest().officialSuites
  const url = `https://raw.githubusercontent.com/${repo}/${branch}/${release}/fhirpath/tests-fhir-${release}.xml`
  const xml = await fetchText(url)
  const directory = resolveContainedDir(REPO_ROOT, 'test-data', 'official', release)
  const xmlPath = resolveContainedFile(directory, `tests-fhir-${release}.xml`, {
    extensions: ['.xml'],
    label: `official ${release} suite XML`,
  })
  writeFileSync(xmlPath, xml)
}

function convert(release: 'r4' | 'r5'): void {
  const directory = resolveContainedDir(REPO_ROOT, 'test-data', 'official', release)
  const fixturesDir = resolveContainedDir(REPO_ROOT, 'test-data', 'official', release, 'fixtures')
  const xmlPath = resolveContainedFile(directory, `tests-fhir-${release}.xml`, {
    extensions: ['.xml'],
    label: `official ${release} suite XML`,
  })
  const xml = readFileSync(xmlPath, 'utf8')
  const document = parser.parse(xml) as { tests: { group: unknown } }
  const groups: OfficialGroup[] = []
  let testCount = 0
  interface ParsedNode {
    test?: unknown
    expression?: unknown
    output?: unknown
    [key: `@_${string}`]: unknown
  }
  for (const groupNode of asArray(document.tests.group) as ParsedNode[]) {
    const group: OfficialGroup = {
      name: String(groupNode['@_name'] ?? ''),
      tests: [],
    }
    if (groupNode['@_description'] !== undefined) {
      group.description = String(groupNode['@_description'])
    }
    for (const testNode of asArray(groupNode.test) as ParsedNode[]) {
      const expressionNode = testNode.expression
      const test: OfficialTest = {
        name: String(testNode['@_name'] ?? `${group.name}-${group.tests.length + 1}`),
        expression: textOf(expressionNode),
        outputs: [],
      }
      if (testNode['@_inputfile'] !== undefined) {
        const inputfile = String(testNode['@_inputfile'])
        resolveContainedFile(fixturesDir, inputfile, {
          extensions: ['.xml', '.json'],
          label: `official ${release} inputfile`,
        })
        test.inputfile = inputfile
      }
      if (testNode['@_predicate'] === 'true') {
        test.predicate = true
      }
      if (testNode['@_mode'] !== undefined) {
        test.mode = String(testNode['@_mode'])
      }
      if (testNode['@_context'] !== undefined) {
        test.context = String(testNode['@_context'])
      }
      if (testNode['@_contextType'] !== undefined) {
        test.contextType = String(testNode['@_contextType'])
      }
      if (testNode['@_skipStaticCheck'] === 'true') {
        test.skipStaticCheck = true
      }
      const invalid =
        typeof expressionNode === 'object' && expressionNode !== null
          ? (expressionNode as Record<string, unknown>)['@_invalid']
          : undefined
      if (invalid !== undefined) {
        test.invalid = String(invalid)
      }
      for (const outputNode of asArray(testNode.output)) {
        test.outputs.push({
          type: String((outputNode as Record<string, unknown>)['@_type'] ?? ''),
          value: textOf(outputNode),
        })
      }
      group.tests.push(test)
      testCount += 1
    }
    groups.push(group)
  }
  writePlainJson(resolve(directory, 'tests.json'), groups)
  console.log(`wrote ${release}/tests.json: ${groups.length} groups, ${testCount} tests`)
}

const shouldFetch = process.argv.includes('--fetch')
for (const release of ['r4', 'r5'] as const) {
  if (shouldFetch) {
    await fetchSuite(release)
  }
  convert(release)
}

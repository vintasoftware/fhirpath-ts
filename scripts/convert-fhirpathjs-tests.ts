/**
 * Converts the HL7/fhirpath.js and beda-software/fhirpath-py YAML test cases
 * (and the R4/model-less FHIR JSON fixtures they reference) into the committed
 * JSON under test-data/fhirpathjs/.
 *
 * Pinned upstream repositories, commits, and extra file lists live in
 * test-data/upstream.json.
 *
 * Usage:
 *   node scripts/convert-fhirpathjs-tests.ts             # fetch pinned commits from test-data/upstream.json
 *   node scripts/convert-fhirpathjs-tests.ts --latest    # fetch upstream branches (master) for drift watch
 *   node scripts/convert-fhirpathjs-tests.ts --fhirpathjs-dir <path> --fhirpathpy-dir <path>
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import yaml from 'js-yaml'

import type { CorpusFile, CorpusTest } from '../src/testing/fhirpathjs-harness.ts'
import { formatGeneratedJson } from './format-generated.ts'
import {
  readUpstreamManifest,
  REPO_ROOT,
  resolveContainedDir,
  resolveContainedFile,
  withGitHubArchive,
} from './test-corpus-utils.ts'

async function writeFormattedJsonText(path: string, jsonText: string): Promise<void> {
  writeFileSync(path, await formatGeneratedJson(jsonText))
}

async function writeFormattedJson(path: string, value: unknown): Promise<void> {
  await writeFormattedJsonText(path, JSON.stringify(value, null, 2))
}

interface RawYamlDoc {
  subject?: unknown
  tests?: unknown[]
}

function flattenTests(
  items: unknown[] | undefined,
  groupPath: string[] = [],
  inheritedDisable = false,
  out: CorpusTest[] = []
): CorpusTest[] {
  for (const item of items ?? []) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      continue
    }
    const record = item as Record<string, unknown>
    const groupKey = Object.keys(record).find(key => key.startsWith('group:'))
    if (groupKey !== undefined) {
      const groupName = groupKey.replace(/^group:*\s*/, '')
      const disabled = inheritedDisable || record['disable'] === true
      const children = record[groupKey]
      if (Array.isArray(children)) {
        flattenTests(children, [...groupPath, groupName], disabled, out)
      }
    } else if ('expression' in record) {
      out.push({
        ...(record as unknown as CorpusTest),
        groupPath,
        inheritedDisable,
      })
    }
  }
  return out
}

function sortKeys(value: unknown): unknown {
  if (value instanceof Date) {
    return value.toISOString()
  }
  if (Array.isArray(value)) {
    return value.map(sortKeys)
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortKeys(record[key])
    }
    return sorted
  }
  return value
}

function convertCasesDirectory(casesDir: string, onlyFiles?: readonly string[]): Record<string, CorpusFile> {
  const allowed = onlyFiles === undefined ? undefined : new Set(onlyFiles)
  const files = readdirSync(casesDir)
    .filter(file => file.endsWith('.yaml') && (allowed === undefined || allowed.has(file)))
    .sort()

  if (allowed !== undefined) {
    for (const expected of allowed) {
      if (!files.includes(expected)) {
        throw new Error(`Expected YAML file ${expected} not found in ${casesDir}`)
      }
    }
  }

  const corpus: Record<string, CorpusFile> = {}
  for (const file of files) {
    const filePath = resolveContainedFile(casesDir, file, {
      extensions: ['.yaml'],
      label: 'YAML case file',
    })
    const doc = (yaml.load(readFileSync(filePath, 'utf8')) ?? {}) as RawYamlDoc
    corpus[file] = sortKeys({
      subject: doc.subject ?? null,
      tests: flattenTests(doc.tests),
    }) as CorpusFile
  }
  return corpus
}

function collectReferencedR4Resources(corpora: Record<string, CorpusFile>[]): string[] {
  const names = new Set<string>()
  for (const corpus of corpora) {
    for (const data of Object.values(corpus)) {
      for (const test of data.tests) {
        if (test.inputfile !== undefined && (test.model === undefined || test.model === 'r4')) {
          if (typeof test.inputfile !== 'string') {
            throw new Error(
              `Invalid R4 fixture inputfile ${JSON.stringify(test.inputfile)}: expected a non-empty plain file name`
            )
          }
          names.add(test.inputfile)
        }
      }
    }
  }
  return [...names].sort()
}

async function syncResources(sourceDir: string, names: string[], destDir: string): Promise<void> {
  const entries = names.map(name => ({
    name,
    srcPath: resolveContainedFile(sourceDir, name, {
      extensions: ['.json'],
      label: 'R4 fixture inputfile',
    }),
    destPath: resolveContainedFile(destDir, name, {
      extensions: ['.json'],
      label: 'R4 fixture inputfile',
    }),
  }))

  mkdirSync(destDir, { recursive: true })
  const wanted = new Set(names)
  for (const existing of readdirSync(destDir)) {
    if (existing.endsWith('.json') && !wanted.has(existing)) {
      rmSync(join(destDir, existing))
    }
  }
  for (const { name, srcPath, destPath } of entries) {
    if (!existsSync(srcPath)) {
      throw new Error(`Referenced R4 fixture ${name} not found in ${sourceDir}`)
    }
    const raw = readFileSync(srcPath, 'utf8')
    JSON.parse(raw)
    await writeFormattedJsonText(destPath, raw)
  }
}

function parseOption(flag: string): string | undefined {
  const index = process.argv.indexOf(flag)
  if (index === -1) {
    return undefined
  }
  const value = process.argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`)
  }
  return resolve(value)
}

async function runWithDir<T>(
  localDir: string | undefined,
  repo: string,
  ref: string,
  fn: (dir: string) => Promise<T>
): Promise<T> {
  if (localDir !== undefined) {
    return fn(localDir)
  }
  return withGitHubArchive(repo, ref, fn)
}

const manifest = readUpstreamManifest()
const useLatest = process.argv.includes('--latest')
const fhirpathJsDir = parseOption('--fhirpathjs-dir')
const fhirpathPyDir = parseOption('--fhirpathpy-dir')

const outDir = resolveContainedDir(REPO_ROOT, 'test-data', 'fhirpathjs')

const fpRef = useLatest ? manifest.fhirpathJs.branch : manifest.fhirpathJs.commit
const pyRef = useLatest ? manifest.fhirpathPy.branch : manifest.fhirpathPy.commit

const pyCorpus = await runWithDir(fhirpathPyDir, manifest.fhirpathPy.repo, pyRef, async dir => {
  const corpus = convertCasesDirectory(resolveContainedDir(dir, 'tests', 'cases'), manifest.fhirpathPy.files)
  await writeFormattedJson(join(outDir, 'cases-py-extras.json'), corpus)
  const testCount = Object.values(corpus).reduce((sum, file) => sum + file.tests.length, 0)
  console.log(`wrote fhirpathjs/cases-py-extras.json: ${Object.keys(corpus).length} files, ${testCount} tests`)
  return corpus
})

await runWithDir(fhirpathJsDir, manifest.fhirpathJs.repo, fpRef, async dir => {
  const casesDir = resolveContainedDir(dir, 'test', 'cases')
  const resourcesDir = resolveContainedDir(dir, 'test', 'resources', 'r4')
  const corpus = convertCasesDirectory(casesDir)
  const resources = collectReferencedR4Resources([corpus, pyCorpus])
  const destResourcesDir = join(outDir, 'resources')
  mkdirSync(destResourcesDir, { recursive: true })
  const safeDestResourcesDir = resolveContainedDir(outDir, 'resources')

  await writeFormattedJson(join(outDir, 'cases.json'), corpus)
  const testCount = Object.values(corpus).reduce((sum, file) => sum + file.tests.length, 0)
  console.log(`wrote fhirpathjs/cases.json: ${Object.keys(corpus).length} files, ${testCount} tests`)

  await syncResources(resourcesDir, resources, safeDestResourcesDir)
  console.log(`synced fhirpathjs/resources/: ${resources.length} fixtures`)
})

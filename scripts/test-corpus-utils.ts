import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export interface UpstreamManifest {
  spec: {
    packageListUrl: string
    version: string
    releasePath: string
  }
  officialSuites: {
    repo: string
    branch: string
  }
  fhirpathJs: {
    repo: string
    branch: string
    tag: string
    commit: string
  }
  fhirpathPy: {
    repo: string
    branch: string
    commit: string
    files: string[]
  }
}

export const REPO_ROOT = resolve(import.meta.dirname, '..')

export function testDataFile(...segments: string[]): string {
  return resolve(REPO_ROOT, 'test-data', ...segments)
}

const PLAIN_FILENAME_RE = /^[A-Za-z0-9._-]+$/

function isStrictlyInside(baseDir: string, targetPath: string): boolean {
  const rel = relative(baseDir, targetPath)
  return (
    rel !== '' &&
    rel !== '.' &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.includes('/') &&
    !rel.includes('\\') &&
    !isAbsolute(rel)
  )
}

export interface ContainedFileOptions {
  extensions: readonly string[]
  label?: string
}

/**
 * Resolves a corpus directory at `root/...segments` and requires its real path
 * to equal `join(realpathSync(root), ...segments)` so neither the directory nor
 * any intermediate segment under `root` can be a symbolic link.
 */
export function resolveContainedDir(root: string, ...segments: string[]): string {
  if (
    segments.length === 0 ||
    segments.some(segment => segment.length === 0 || segment === '.' || segment === '..' || /[\\/]/.test(segment))
  ) {
    throw new Error(`Invalid corpus directory segments ${JSON.stringify(segments)}: expected plain path segments`)
  }
  const resolvedRoot = resolve(root)
  const realRoot = realpathSync(resolvedRoot)
  const target = join(resolvedRoot, ...segments)
  const expected = join(realRoot, ...segments)
  let realTarget: string
  try {
    realTarget = realpathSync(target)
  } catch (error) {
    throw new Error(`Expected corpus directory ${segments.join('/')} not found under ${resolvedRoot}`, {
      cause: error,
    })
  }
  if (realTarget !== expected) {
    throw new Error(
      `Invalid corpus directory ${segments.join('/')}: real path ${realTarget} does not match expected ${expected} (symbolic links are not allowed)`
    )
  }
  if (!lstatSync(realTarget).isDirectory()) {
    throw new Error(`Invalid corpus directory ${segments.join('/')}: ${realTarget} is not a directory`)
  }
  return realTarget
}

/**
 * Validates an upstream-supplied file name and resolves it directly inside
 * `baseDir`. Rejects non-plain names, leading dots, path separators, `..`,
 * disallowed extensions, symbolic links, and any path that escapes `baseDir`.
 */
export function resolveContainedFile(baseDir: string, name: unknown, options: ContainedFileOptions): string {
  const label = options.label ?? 'file name'
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error(`Invalid ${label} ${JSON.stringify(name)}: expected a non-empty plain file name`)
  }
  const hasAllowedExtension = options.extensions.some(ext => name.endsWith(ext) && name.length > ext.length)
  if (
    !PLAIN_FILENAME_RE.test(name) ||
    name.startsWith('.') ||
    name.includes('..') ||
    name.includes('/') ||
    name.includes('\\') ||
    !hasAllowedExtension
  ) {
    throw new Error(
      `Invalid ${label} ${JSON.stringify(name)}: must be a plain file name ending in ${options.extensions.join(' or ')} without path separators or ".."`
    )
  }
  const resolvedBase = resolve(baseDir)
  const resolvedTarget = resolve(resolvedBase, name)
  if (!isStrictlyInside(resolvedBase, resolvedTarget)) {
    throw new Error(`Invalid ${label} ${JSON.stringify(name)}: resolved path escapes ${resolvedBase}`)
  }
  const targetStat = lstatSync(resolvedTarget, { throwIfNoEntry: false })
  if (targetStat !== undefined) {
    if (targetStat.isSymbolicLink()) {
      throw new Error(`Invalid ${label} ${JSON.stringify(name)}: symbolic links are not allowed`)
    }
    if (existsSync(resolvedBase)) {
      const realBase = realpathSync(resolvedBase)
      const realTarget = realpathSync(resolvedTarget)
      if (!isStrictlyInside(realBase, realTarget)) {
        throw new Error(`Invalid ${label} ${JSON.stringify(name)}: real path escapes ${realBase}`)
      }
    }
  }
  return resolvedTarget
}

export function readUpstreamManifest(): UpstreamManifest {
  return JSON.parse(readFileSync(testDataFile('upstream.json'), 'utf8')) as UpstreamManifest
}

export function writePlainJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

export async function fetchText(url: string): Promise<string> {
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`)
  }
  return response.text()
}

export async function fetchJson<T>(url: string): Promise<T> {
  return JSON.parse(await fetchText(url)) as T
}

/** Downloads and extracts a GitHub repo archive at `ref` into a temporary directory. */
export async function withGitHubArchive<T>(repo: string, ref: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const tempRoot = mkdtempSync(join(tmpdir(), 'fhirpath-upstream-'))
  try {
    const archivePath = join(tempRoot, 'archive.tar.gz')
    const extractDir = join(tempRoot, 'src')
    const url = `https://codeload.github.com/${repo}/tar.gz/${ref}`
    const response = await fetch(url)
    if (!response.ok) {
      throw new Error(`Failed to download ${url}: ${response.status} ${response.statusText}`)
    }
    writeFileSync(archivePath, Buffer.from(await response.arrayBuffer()))
    execFileSync('mkdir', ['-p', extractDir])
    execFileSync('tar', ['-xzf', archivePath, '-C', extractDir, '--strip-components=1'])
    return await fn(extractDir)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string | undefined
}

export function parseSemver(version: string): ParsedSemver | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version.trim())
  if (match === null) {
    return undefined
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4],
  }
}

/**
 * Compares two semver strings. Returns <0 if a < b, 0 if equal, >0 if a > b.
 * A stable version (no prerelease) sorts after a prerelease with the same core.
 */
export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (left === undefined || right === undefined) {
    throw new Error(`Invalid semver comparison: ${a} vs ${b}`)
  }
  if (left.major !== right.major) {
    return left.major - right.major
  }
  if (left.minor !== right.minor) {
    return left.minor - right.minor
  }
  if (left.patch !== right.patch) {
    return left.patch - right.patch
  }
  if (left.prerelease === right.prerelease) {
    return 0
  }
  if (left.prerelease === undefined) {
    return 1
  }
  if (right.prerelease === undefined) {
    return -1
  }
  return left.prerelease.localeCompare(right.prerelease)
}

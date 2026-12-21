import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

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

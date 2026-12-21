/**
 * Checks upstream release and specification drift for the weekly drift-watch
 * workflow. Reads pinned/targeted versions from test-data/upstream.json and
 * package.json / pnpm-lock.yaml, writes a markdown summary to stdout and
 * $GITHUB_STEP_SUMMARY (when set), and exits non-zero when a newer release
 * requires attention.
 *
 * Usage:
 *   node scripts/check-upstream-drift.ts fhirpathjs-release
 *   node scripts/check-upstream-drift.ts fhirpath-spec
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { compareSemver, fetchJson, parseSemver, readUpstreamManifest, REPO_ROOT } from './test-corpus-utils.ts'

function reportSummary(lines: string[]): void {
  const markdown = `${lines.join('\n')}\n`
  process.stdout.write(markdown)
  const summaryPath = process.env['GITHUB_STEP_SUMMARY']
  if (summaryPath !== undefined && summaryPath !== '') {
    appendFileSync(summaryPath, markdown)
  }
}

function readTestedFhirpathJsVersion(): string {
  const installedPkg = resolve(REPO_ROOT, 'node_modules/fhirpath/package.json')
  if (existsSync(installedPkg)) {
    const pkg = JSON.parse(readFileSync(installedPkg, 'utf8')) as { version?: string }
    if (pkg.version !== undefined) {
      return pkg.version
    }
  }
  const lockfilePath = resolve(REPO_ROOT, 'pnpm-lock.yaml')
  if (existsSync(lockfilePath)) {
    const lockfile = readFileSync(lockfilePath, 'utf8')
    const match = /^\s+fhirpath:\s*\n\s+specifier:[^\n]*\n\s+version:\s*([^\s(]+)/m.exec(lockfile)
    if (match?.[1] !== undefined) {
      return match[1]
    }
  }
  return readUpstreamManifest().fhirpathJs.tag
}

async function checkFhirpathJsRelease(): Promise<void> {
  const manifest = readUpstreamManifest()
  const testedVersion = readTestedFhirpathJsVersion()
  const latest = await fetchJson<{ version: string }>('https://registry.npmjs.org/fhirpath/latest')
  const latestVersion = latest.version
  const diff = compareSemver(latestVersion, testedVersion)

  const lines = [
    '## fhirpath.js npm release check',
    '',
    `- **Tested version:** \`${testedVersion}\` (pinned corpus tag: \`${manifest.fhirpathJs.tag}\`, commit: \`${manifest.fhirpathJs.commit.slice(0, 12)}\`)`,
    `- **Latest npm version:** \`${latestVersion}\``,
    '',
  ]

  if (diff > 0) {
    lines.push(
      `Newer \`fhirpath\` release available on npm (\`${testedVersion}\` -> \`${latestVersion}\`). Bump the \`fhirpath\` devDependency, re-vendor \`test-data/fhirpathjs/\` with \`node scripts/convert-fhirpathjs-tests.ts\`, and triage differences.`
    )
    reportSummary(lines)
    process.exitCode = 1
    return
  }

  lines.push('No drift: tested `fhirpath` version matches the latest npm release.')
  reportSummary(lines)
}

interface PackageListEntry {
  version: string
  date?: string
  status?: string
  path?: string
  desc?: string
}

interface PackageList {
  list: PackageListEntry[]
}

const NON_PUBLISHED_STATUSES = new Set(['ci-build', 'ballot', 'draft', 'preview', 'qa-preview', 'withdrawn'])

async function checkFhirpathSpec(): Promise<void> {
  const { spec } = readUpstreamManifest()
  const packageList = await fetchJson<PackageList>(spec.packageListUrl)

  const newerPublished: PackageListEntry[] = []
  const newerBallots: PackageListEntry[] = []
  let latestPublished: PackageListEntry | undefined

  for (const entry of packageList.list) {
    const parsed = parseSemver(entry.version)
    if (parsed === undefined) {
      continue
    }
    const status = entry.status ?? ''
    if (status === 'ci-build') {
      continue
    }
    if (status === 'ballot') {
      if (compareSemver(entry.version, spec.version) > 0) {
        newerBallots.push(entry)
      }
      continue
    }
    if (NON_PUBLISHED_STATUSES.has(status) || parsed.prerelease !== undefined) {
      continue
    }
    if (latestPublished === undefined || compareSemver(entry.version, latestPublished.version) > 0) {
      latestPublished = entry
    }
    if (compareSemver(entry.version, spec.version) > 0) {
      newerPublished.push(entry)
    }
  }

  const lines = [
    '## FHIRPath specification release check',
    '',
    `- **Targeted spec version:** \`${spec.version}\` (${spec.releasePath})`,
    `- **Latest published version:** ${latestPublished === undefined ? 'none found' : `\`${latestPublished.version}\` (${latestPublished.status ?? 'published'}, ${latestPublished.date ?? 'n/a'})`}`,
    '',
  ]

  if (newerBallots.length > 0) {
    lines.push('### Newer ballots (informational, does not fail)')
    lines.push('')
    for (const ballot of newerBallots) {
      const link = ballot.path !== undefined ? `[${ballot.version}](${ballot.path})` : `\`${ballot.version}\``
      const detail = [ballot.date, ballot.desc].filter(Boolean).join(' — ')
      lines.push(`- ${link}${detail === '' ? '' : `: ${detail}`}`)
    }
    lines.push('')
  }

  if (newerPublished.length > 0) {
    lines.push('### Newer published releases')
    lines.push('')
    for (const release of newerPublished) {
      const link = release.path !== undefined ? `[${release.version}](${release.path})` : `\`${release.version}\``
      lines.push(`- ${link} (${release.status ?? 'published'}, ${release.date ?? 'n/a'})`)
    }
    lines.push('')
    lines.push('Review the new FHIRPath specification release and update `test-data/upstream.json` when adopted.')
    reportSummary(lines)
    process.exitCode = 1
    return
  }

  lines.push(`No published spec release newer than \`${spec.version}\`.`)
  reportSummary(lines)
}

const command = process.argv[2]
if (command === 'fhirpathjs-release') {
  await checkFhirpathJsRelease()
} else if (command === 'fhirpath-spec') {
  await checkFhirpathSpec()
} else {
  console.error('Usage: node scripts/check-upstream-drift.ts <fhirpathjs-release|fhirpath-spec>')
  process.exitCode = 1
}

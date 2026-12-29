import assert from 'node:assert/strict'
import { execFile, type ExecFileException, execFileSync, spawnSync } from 'node:child_process'
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

interface PackageManifest {
  version?: string
  bin?: string | Record<string, string>
  exports?: Record<string, unknown>
  publishConfig?: { exports?: Record<string, unknown> }
  peerDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

function assertString(value: unknown, message: string): asserts value is string {
  assert.equal(typeof value, 'string', message)
}

const root = fileURLToPath(new URL('..', import.meta.url))
const fixturesDirectory = join(root, 'scripts', 'package-check-fixtures')
const rawArguments = process.argv.slice(2)
const arguments_ = rawArguments[0] === '--' ? rawArguments.slice(1) : rawArguments
if (arguments_.length !== 0 && (arguments_.length !== 2 || arguments_[0] !== '--output')) {
  throw new Error('usage: pnpm check:package [-- --output <tarball>]')
}
const output = arguments_[1] === undefined ? undefined : resolve(arguments_[1])
const temporaryRoot = mkdtempSync(join(tmpdir(), 'fhirpath-ts-package-'))
const packDirectory = join(temporaryRoot, 'pack')
const consumerDirectory = join(temporaryRoot, 'consumer')

// pnpm exposes its settings to lifecycle scripts as npm_config_* variables.
// npm 11 warns about pnpm-only names, so the temporary local install gets a
// clean environment and reads any standard npm configuration from files. The
// real publish runs outside this script and retains its OIDC environment.
const npmEnvironment: NodeJS.ProcessEnv = {}
for (const [key, value] of Object.entries(process.env)) {
  if (!key.toLowerCase().startsWith('npm_config_')) {
    npmEnvironment[key] = value
  }
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

function packageBin(packageName: string, command: string): string {
  const packageDirectory = join(root, 'node_modules', packageName)
  const { bin } = readJson<PackageManifest>(join(packageDirectory, 'package.json'))
  const relativePath = typeof bin === 'string' ? bin : bin?.[command]
  assertString(relativePath, `${packageName} does not declare the ${command} bin`)
  return resolve(packageDirectory, relativePath)
}

const tools = {
  npm: packageBin('npm', 'npm'),
  publint: packageBin('publint', 'publint'),
  attw: packageBin('@arethetypeswrong/cli', 'attw'),
}

type ToolName = keyof typeof tools

function runTool(name: ToolName, args: string[], cwd = root, environment: NodeJS.ProcessEnv = process.env): void {
  execFileSync(process.execPath, [tools[name], ...args], { cwd, env: environment, stdio: 'inherit' })
}

function packWithPnpm(args: string[]): string {
  const executable = process.env['npm_execpath']
  assertString(executable, 'run this check through pnpm')
  const isJavaScript = /\.(?:cjs|mjs|js)$/i.test(executable)
  const command = isJavaScript ? process.execPath : executable
  const commandArguments = isJavaScript ? [executable, ...args] : args
  const result = spawnSync(command, commandArguments, {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(executable),
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  if (result.error !== undefined) {
    throw result.error
  }
  assert.equal(result.status, 0, `pnpm pack exited with status ${result.status}`)
  return result.stdout
}

/** Installs the repository's `source` package as the consumer's `name`, replacing an earlier link. */
function linkPeer(name: string, source = name): void {
  const sourceDirectory = join(root, 'node_modules', source)
  if (!existsSync(sourceDirectory)) {
    throw new Error(`Missing ${source}; run pnpm install before pnpm check:package`)
  }
  const target = join(consumerDirectory, 'node_modules', name)
  rmSync(target, { force: true })
  symlinkSync(sourceDirectory, target, process.platform === 'win32' ? 'junction' : 'dir')
}

function runCli(args: string[]): ReturnType<typeof spawnSync> {
  const executable = join(
    consumerDirectory,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'fhirpath-check.cmd' : 'fhirpath-check'
  )
  return spawnSync(executable, args, {
    cwd: consumerDirectory,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  })
}

/**
 * Runs the consumer with `typescriptPackage` installed as its `typescript`:
 * the runtime imports, declaration emit for a library that exports engines and
 * DTOs, a type check of the fixtures against the published declarations and the
 * emitted ones, and the CLI, which loads the consumer's `typescript`.
 */
async function checkConsumer(typescriptPackage: string): Promise<string> {
  linkPeer('typescript', typescriptPackage)
  const { version } = readJson<PackageManifest>(join(consumerDirectory, 'node_modules', 'typescript', 'package.json'))
  assertString(version, `${typescriptPackage} does not declare a version`)
  console.log(`package check: consumer with TypeScript ${version}`)
  // TypeScript 7 supplies `fhirpath-ts/sites` with other modules than 5 and 6 do.
  copyFileSync(
    join(fixturesDirectory, `sites.typescript-${version.startsWith('7.') ? 7 : 5}.ts`),
    join(consumerDirectory, 'sites.ts')
  )

  const tsc = packageBin(typescriptPackage, 'tsc')
  /** Runs Node in the consumer, and gives what a failed run printed. */
  const failureOf = (...args: string[]): Promise<string> =>
    promisify(execFile)(process.execPath, args, { cwd: consumerDirectory }).then(
      () => '',
      (error: ExecFileException) => `${error.message}\n${error.stdout}`
    )
  const emitted = join(consumerDirectory, 'emitted')
  rmSync(emitted, { recursive: true, force: true })
  // One program each: a shared one loads both entry points, whichever a library imports.
  const [factory, ...failures] = await Promise.all([
    // The heap limit makes a type that expands without end fail in seconds.
    failureOf('--max-old-space-size=1024', tsc, '--project', 'tsconfig.declarations-factory.json'),
    failureOf(tsc, '--project', 'tsconfig.declarations.json'),
    failureOf(tsc, '--project', 'tsconfig.declarations-root.json'),
    failureOf(tsc, '--project', 'tsconfig.sites.json'),
    failureOf('runtime.mjs'),
  ])
  assert.match(factory, /TS4094: Property 'column'/, factory)
  assert(
    failures.every(failure => failure === ''),
    failures.join('\n')
  )
  copyFileSync(join(consumerDirectory, 'declarations.use.ts'), join(emitted, 'declarations.use.ts'))
  const failure = await failureOf(tsc, '--project', 'tsconfig.json')
  assert(failure === '', failure)

  const sourceCheck = runCli(['--no-import', 'bad.ts'])
  const sourceOutput = `${sourceCheck.stdout}${sourceCheck.stderr}`
  assert.equal(sourceCheck.status, 1, sourceOutput)
  assert.match(sourceOutput, /unknown-element/)

  const dtoCheck = runCli(['--dtos', 'patient.dto.fixture.ts'])
  const dtoOutput = `${dtoCheck.stdout}${dtoCheck.stderr}`
  assert.equal(dtoCheck.status, 0, dtoOutput)
  assert.match(dtoOutput, /analyzed 1 DTO\(s\) from 1 module\(s\)/)
  return version
}

/** TypeScript 7.0 is in the peer range for its types alone: the CLI must name the versions it can use. */
function checkCliWithoutCompilerApi(): void {
  const directory = join(consumerDirectory, 'node_modules', 'typescript')
  rmSync(directory)
  mkdirSync(directory)
  // What 7.0 exports at the paths that the CLI imports.
  const manifest = { name: 'typescript', version: '7.0.2', type: 'module', exports: { '.': './version.cjs' } }
  writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest))
  writeFileSync(join(directory, 'version.cjs'), "exports.version = '7.0.2'")
  const { status, stdout, stderr } = runCli(['--no-import', 'bad.ts'])
  assert.equal(status, 2, `${stdout}${stderr}`)
  assert.match(`${stderr}`, /TypeScript 7\.0\.2 has no stable compiler API.*Install TypeScript 7\.1 or later/)
}

try {
  if (!existsSync(join(root, 'dist', 'index.js'))) {
    throw new Error('Missing dist; run pnpm build before pnpm check:package')
  }

  const manifest = readJson<PackageManifest>(join(root, 'package.json'))
  assert(manifest.exports, 'package.json must declare exports')
  assert(manifest.publishConfig?.exports, 'publishConfig must declare the published exports')
  assert.deepEqual(
    Object.keys(manifest.publishConfig.exports).sort(),
    Object.keys(manifest.exports).sort(),
    'source and published exports must expose the same entry points'
  )
  // The consumer also runs with the lowest TypeScript the peer range admits,
  // installed from the devDependency alias named after it: `typescript-5-4`
  // for `>=5.4.0`.
  const typescriptFloor = /^>=(\d+)\.(\d+)\.0 /.exec(manifest.peerDependencies?.['typescript'] ?? '')
  assert(typescriptFloor, 'the typescript peer range must start at a minor release (>=X.Y.0)')
  const [, floorMajor, floorMinor] = typescriptFloor
  const floorPackage = `typescript-${floorMajor}-${floorMinor}`
  assert.match(
    manifest.devDependencies?.[floorPackage] ?? '',
    new RegExp(`^npm:typescript@${floorMajor}\\.${floorMinor}\\.\\d+$`),
    `devDependencies must pin ${floorPackage} to a typescript@${floorMajor}.${floorMinor}.x release, the peer range's floor`
  )

  mkdirSync(packDirectory)
  mkdirSync(consumerDirectory)
  for (const fixture of readdirSync(fixturesDirectory)) {
    copyFileSync(join(fixturesDirectory, fixture), join(consumerDirectory, fixture))
  }

  const packOutput = packWithPnpm([
    'pack',
    '--config.ignore-scripts=true',
    '--json',
    '--pack-destination',
    packDirectory,
  ])
  const { filename, files } = JSON.parse(packOutput) as {
    filename?: unknown
    files?: { path?: unknown }[]
  }
  assertString(filename, 'pnpm pack did not report a tarball filename')
  assert(Array.isArray(files), 'pnpm pack did not report the packed files')
  const packedPaths = new Set(files.flatMap(file => (typeof file.path === 'string' ? [file.path] : [])))
  const leakedArtifacts = [...packedPaths].filter(
    path => path.startsWith('src/typed/verification/') || path.startsWith('dist/typed/verification/')
  )
  assert.deepEqual(leakedArtifacts, [], `verification artifacts leaked into the package: ${leakedArtifacts.join(', ')}`)
  const generatedArtifacts = [...packedPaths].filter(
    path => path.startsWith('src/typed/generated/') || path.startsWith('dist/typed/generated/')
  )
  assert.deepEqual(
    generatedArtifacts,
    [],
    `generated verification artifacts leaked into the package: ${generatedArtifacts.join(', ')}`
  )
  assert(packedPaths.has('src/typed/metadata-compact.ts'), 'the source type metadata is missing')
  assert(packedPaths.has('dist/typed/metadata-compact.d.ts'), 'the built type metadata is missing')
  const tarball = resolve(packDirectory, filename)

  runTool('publint', ['run', tarball, '--strict', '--pack=false'])
  runTool('attw', [tarball, '--profile', 'esm-only'])
  runTool(
    'npm',
    ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', tarball],
    consumerDirectory,
    npmEnvironment
  )

  // Use the exact optional peers from the repository lockfile without a second
  // registry resolution in the temporary consumer.
  linkPeer('eslint')
  const typescriptVersions: string[] = []
  for (const typescriptPackage of ['typescript', floorPackage, 'typescript-6-0', 'typescript-7-1']) {
    typescriptVersions.push(await checkConsumer(typescriptPackage))
  }
  checkCliWithoutCompilerApi()

  if (output !== undefined) {
    mkdirSync(dirname(output), { recursive: true })
    copyFileSync(tarball, output, constants.COPYFILE_EXCL)
  }

  console.log(
    `package check: runtime, types, declaration emit, source CLI, and DTO CLI passed with TypeScript ${typescriptVersions.join(', ')}${output ? `; wrote ${output}` : ''}`
  )
} finally {
  rmSync(temporaryRoot, { recursive: true, force: true })
}

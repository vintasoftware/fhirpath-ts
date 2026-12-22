import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { build, createLogger, createServer, type Plugin, type ViteDevServer } from 'vite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { precompileDtoModules } from './modules.ts'
import { precompileDtos, type PrecompileOptions } from './vite.ts'

const ENGINE_MODULE = [
  "import { FhirPathEngine } from 'fhirpath-ts'",
  "import { r4Model } from 'fhirpath-ts/r4'",
  '',
  'const engine = new FhirPathEngine({',
  '  model: r4Model,',
  "  env: { official: 'official' },",
  '  functions: { shout: { fn: (input: unknown[]) => input.map(value => String(value).toUpperCase()) } },',
  '})',
  '',
  "export class NameDto extends engine.defineDto('HumanName') {",
  "  full = this.column(\"given.join(' ') & ' ' & family\")",
  '}',
  '',
  'export const fp = engine.register(NameDto)',
  '',
  "export class ResourceRow extends fp.defineView('Resource') {",
  "  id = this.column('id')",
  '}',
].join('\n')

const PATIENT_MODULE = [
  "import { fp, ResourceRow } from './datatypes.dto.ts'",
  '',
  "export class PatientRow extends fp.defineView('Patient', { base: ResourceRow, callerEnv: ['clinic'] }) {",
  "  name = this.column('name.where(use = %official).first().full()')",
  "  loud = this.column('name.family.first().shout()')",
  '  hasPhone = this.criteria("telecom.where(system = \'phone\').exists()")',
  "  clinic = this.column('%clinic')",
  '',
  '  get label(): string {',
  "    return `${this.name ?? '?'} (${this.id ?? '?'})`",
  '  }',
  '}',
].join('\n')

// Every class the factory makes is named Row; the module binds each one under another name.
const FACTORY_MODULE = [
  "import { r4 } from 'fhirpath-ts/r4'",
  '',
  'function view(path: string) {',
  "  class Row extends r4.defineView('Patient') {",
  '    value = this.column(path as never)',
  '  }',
  '  return Row',
  '}',
  '',
  "export const IdRow = view('id')",
  "const FamilyRow = view('name.family')",
  'export { FamilyRow as Family, Made }',
  "const Made = view('name.given.first()')",
  'export default Made',
].join('\n')

// Binds a class that another module declares, and sorts before that module.
const ALIAS_MODULE = [
  "import { PatientRow } from './patient.dto.ts'",
  '',
  'export const LegacyPatientRow = PatientRow',
].join('\n')

const ENTRY = [
  "import { PatientRow } from './patient.dto.ts'",
  "export { NameDto } from './datatypes.dto.ts'",
  '',
  'export function rows(patients: unknown[]): unknown[] {',
  "  return PatientRow.from(patients as never, { env: { clinic: 'North' } }).map(row => ({ ...row, label: row.label }))",
  '}',
].join('\n')

const patients = [
  {
    resourceType: 'Patient',
    id: 'amy',
    name: [
      { use: 'nickname', given: ['Ames'] },
      { use: 'official', family: 'Shaw', given: ['Amy', 'Valerie'] },
    ],
    telecom: [{ system: 'phone', value: '555-0100' }],
  },
  { resourceType: 'Patient', id: 'sparse' },
]

/** A project whose `fhirpath-ts` import resolves to this repository, as in an installed project. */
function project(files: Record<string, string>): string {
  const directory = mkdtempSync(join(tmpdir(), 'fhirpath-precompile-'))
  mkdirSync(join(directory, 'node_modules'), { recursive: true })
  symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
  for (const [name, source] of Object.entries(files)) {
    const file = join(directory, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, source)
  }
  return directory
}

const FILES = { 'datatypes.dto.ts': ENGINE_MODULE, 'patient.dto.ts': PATIENT_MODULE, 'main.ts': ENTRY }

/** Bundles `main.ts` with Vite and returns the bundle's source and its `rows()` result. */
async function bundle(
  directory: string,
  options?: Partial<PrecompileOptions> | false,
  alias: { find: RegExp; replacement: string }[] = []
): Promise<{ code: string; rows: unknown; warnings: string[] }> {
  const warnings: string[] = []
  await build({
    root: directory,
    configFile: false,
    logLevel: 'silent',
    resolve: { alias },
    plugins: options === false ? [] : [precompileDtos({ dtos: '*.dto.ts', cwd: directory, ...options })],
    build: {
      lib: { entry: join(directory, 'main.ts'), formats: ['es'], fileName: () => 'bundle.mjs' },
      outDir: join(directory, 'out'),
      minify: false,
      rollupOptions: { onwarn: warning => void warnings.push(warning.message) },
    },
  })
  const file = join(directory, 'out', 'bundle.mjs')
  const module = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as {
    rows(input: unknown[]): unknown
  }
  return { code: readFileSync(file, 'utf8'), rows: module.rows(patients), warnings }
}

// Each test runs a Vite build, and the plugin imports the project's modules in a second process.
describe('precompileDtos', { timeout: 60_000 }, () => {
  // Vitest's NODE_ENV would make `import.meta.env.DEV` true in these builds.
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'production')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('bundles DTO modules without the engine, and the bundle gives the engine result', async () => {
    const directory = project(FILES)
    const interpreted = await bundle(directory, false)
    const compiled = await bundle(directory)

    expect(compiled.rows).toEqual(interpreted.rows)
    expect(compiled.rows).toEqual([
      {
        id: 'amy',
        name: 'Amy Valerie Shaw',
        loud: 'SHAW',
        hasPhone: true,
        clinic: 'North',
        label: 'Amy Valerie Shaw (amy)',
      },
      // A column called on an empty focus still runs its body, where `&` reads empty as ''.
      { id: 'sparse', name: ' ', loud: undefined, hasPhone: false, clinic: 'North', label: '  (sparse)' },
    ])
    // The parser, the evaluator, and the R4 model are in the engine bundle only.
    expect(interpreted.code).toContain('evaluateNode')
    expect(compiled.code).not.toContain('evaluateNode')
    expect(compiled.code).not.toContain('tokenize')
    expect(compiled.code.length).toBeLessThan(interpreted.code.length / 20)
  })

  it('redirects engine imports that the build aliases to files', async () => {
    const directory = project(FILES)
    const source = resolve(import.meta.dirname, '..')
    const compiled = await bundle(directory, {}, [
      { find: /^fhirpath-ts$/, replacement: join(source, 'index.ts') },
      { find: /^fhirpath-ts\/r4$/, replacement: join(source, 'r4/index.ts') },
    ])
    expect(compiled.rows).toMatchObject([{ id: 'amy', name: 'Amy Valerie Shaw' }, { id: 'sparse' }])
    expect(compiled.code).not.toContain('evaluateNode')
  })

  it('defaults dtos to **/*.dto.ts with zero options', async () => {
    const directory = project(FILES)
    await build({
      root: directory,
      configFile: false,
      logLevel: 'silent',
      plugins: [precompileDtos({ cwd: directory })],
      build: {
        lib: { entry: join(directory, 'main.ts'), formats: ['es'], fileName: () => 'bundle.mjs' },
        outDir: join(directory, 'out'),
        minify: false,
      },
    })
    const file = join(directory, 'out', 'bundle.mjs')
    const code = readFileSync(file, 'utf8')
    const mod = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as { rows(input: unknown[]): unknown }
    expect(mod.rows(patients)).toMatchObject([{ id: 'amy', name: 'Amy Valerie Shaw' }, { id: 'sparse' }])
    expect(code).not.toContain('evaluateNode')
    // Calling precompileDtos() with no arguments at all also uses the default glob.
    expect(precompileDtos().name).toBe('fhirpath-ts:precompile')
  })

  it('resolves Vite path aliases and tsconfig paths inside DTO modules', async () => {
    const directory = project({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['lib/*'] } },
      }),
      'lib/constants.ts': "export const OFFICIAL = 'official'\n",
      'shared/engine.dto.ts': [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        "import { OFFICIAL } from '@lib/constants'",
        '',
        'export const fp = new FhirPathEngine({ model: r4Model, env: { official: OFFICIAL } })',
      ].join('\n'),
      'patient.dto.ts': [
        "import { fp } from '@/engine.dto.ts'",
        '',
        "export class PatientRow extends fp.defineView('Patient') {",
        "  name = this.column('name.where(use = %official).first().family')",
        '}',
      ].join('\n'),
      'main.ts': [
        "import { PatientRow } from './patient.dto.ts'",
        '',
        'export function rows(patients: unknown[]): unknown[] {',
        '  return PatientRow.from(patients as never).map(row => ({ ...row }))',
        '}',
      ].join('\n'),
    })
    const compiled = await bundle(directory, { dtos: '**/*.dto.ts' }, [
      { find: /^@\//, replacement: `${join(directory, 'shared')}/` },
    ])
    expect(compiled.rows).toEqual([{ name: 'Shaw' }, { name: undefined }])
    expect(compiled.code).not.toContain('evaluateNode')
  })

  it('fails the build on an expression it cannot compile, and names it', async () => {
    const directory = project({
      ...FILES,
      'patient.dto.ts': PATIENT_MODULE.replace("this.column('%clinic')", "this.column('today()')"),
    })
    await expect(bundle(directory)).rejects.toThrow(
      /1 expression\(s\) cannot be compiled:\n {2}PatientRow\.clinic \(patient\.dto\.ts\): the compiler does not translate today\(\)\nRewrite them, or set onUnsupported: 'interpret'/
    )
  })

  it("keeps every module on the engine with onUnsupported: 'interpret'", async () => {
    const directory = project({
      ...FILES,
      'main.ts': ENTRY.replace("clinic: 'North'", 'clinic: 1'),
      'patient.dto.ts': PATIENT_MODULE.replace("this.column('%clinic')", "this.column('today().exists()')"),
    })
    const { code, rows } = await bundle(directory, { onUnsupported: 'interpret' })
    expect(code).toContain('evaluateNode')
    expect(rows).toMatchObject([{ id: 'amy', clinic: true }, { id: 'sparse' }])
  })

  describe('compiled modules that throw when they load', () => {
    const OUTSIDE_ENGINE = [
      "import { FhirPathEngine } from 'fhirpath-ts'",
      "import { r4Model } from 'fhirpath-ts/r4'",
      '',
      'export const fp = new FhirPathEngine({ model: r4Model })',
      "export const view = () => class Made extends fp.defineView('Patient') { id = this.column('id') }",
      "export class DeclaredRow extends fp.defineView('Patient') { id = this.column('id') }",
    ].join('\n')
    const outside = (name: string): string =>
      `row.dto.ts: ${name} was precompiled, but its engine was constructed outside the precompiled modules; add the module that calls new FhirPathEngine() to the precompile plugin's 'dtos'`

    it.each([
      [
        'a class on an engine from a module outside the patterns',
        "import { fp } from './engine.ts'\nexport class Row extends fp.defineView('Patient') { id = this.column('id') }",
        outside('Row'),
      ],
      [
        'a class from a factory outside the patterns, on its own engine',
        "import { view } from './engine.ts'\nexport const Row = view()",
        outside('Made'),
      ],
      [
        'another name for a class outside the patterns',
        "import { DeclaredRow } from './engine.ts'\nexport const Row = DeclaredRow",
        outside('DeclaredRow'),
      ],
    ])('fails the build on %s', async (_, row, message) => {
      const files = { 'engine.ts': OUTSIDE_ENGINE, 'row.dto.ts': row }
      const main = "export { Row } from './row.dto.ts'\nexport const rows = () => []"
      await expect(bundle(project({ ...files, 'main.ts': main }))).rejects.toThrow(
        `1 class(es) throw when the bundle loads:\n  ${message}`
      )
    })

    it.each([
      ['the engine', { 'engine.ts': OUTSIDE_ENGINE }, './engine.ts'],
      [
        'a package that constructs it',
        {
          'node_modules/@acme/fhir/package.json': JSON.stringify({
            name: '@acme/fhir',
            type: 'module',
            main: 'index.js',
          }),
          'node_modules/@acme/fhir/index.js': [
            "import { r4 } from 'fhirpath-ts/r4'",
            "export class DeclaredRow extends r4.defineView('Patient') { id = this.column('id') }",
          ].join('\n'),
        },
        '@acme/fhir',
      ],
    ])('fails a build that leaves %s to its host, in every output format', async (_, files, engine) => {
      const directory = project({
        ...files,
        'row.dto.ts': `import { DeclaredRow } from '${engine}'\nexport const Row = DeclaredRow`,
      })
      const built = build({
        root: directory,
        configFile: false,
        logLevel: 'silent',
        plugins: [precompileDtos({ cwd: directory })],
        build: {
          lib: { entry: join(directory, 'row.dto.ts'), formats: ['es', 'cjs'] },
          outDir: join(directory, 'out'),
          rollupOptions: { external: [/^fhirpath-ts/, /^@acme/] },
        },
      })
      await expect(built).rejects.toThrow(outside('DeclaredRow'))
    })

    // The engine is in each of these bundles, so the build loads the modules, and none of them throws in the bundle.
    const SERVER_ROW =
      "import { fp } from './engine.ts'\nexport class ServerRow extends fp.defineView('Patient') { id = this.column('id') }"
    it.each([
      [
        'the application imports the module in development only',
        { 'server.dto.ts': SERVER_ROW, 'main.ts': `${ENTRY}\nif (import.meta.env.DEV) void import('./server.dto.ts')` },
      ],
      [
        'the bundler drops the module',
        {
          'package.json': JSON.stringify({ type: 'module', sideEffects: false }),
          'server.dto.ts': SERVER_ROW,
          'patient.dto.ts': `import { ServerRow } from './server.dto.ts'\n${PATIENT_MODULE}\nexport const server = () => ServerRow`,
        },
      ],
      [
        'a matched module evaluates on the server only',
        {
          'patient.dto.ts': `${PATIENT_MODULE}\nif (typeof window === 'undefined' && !globalThis.isBundle) fp.evaluate('id', {})`,
        },
      ],
      [
        'a matched module evaluates later, and keeps a timer running',
        {
          'patient.dto.ts': `${PATIENT_MODULE}\nif (!globalThis.isBundle) {\n  setImmediate(() => fp.evaluate('id', {}))\n  setInterval(() => undefined, 1000)\n}`,
        },
      ],
    ])('builds when %s', async (_, files) => {
      const directory = project({ ...FILES, 'engine.ts': OUTSIDE_ENGINE, ...files })
      const main = join(directory, 'main.ts')
      writeFileSync(
        main,
        `${readFileSync(main, 'utf8')}\nimport { fp as other } from './engine.ts'\nexport const engine = other`
      )
      vi.stubGlobal('isBundle', true)
      const { rows, code } = await bundle(directory)
      expect(rows).toMatchObject([{ id: 'amy' }, { id: 'sparse' }])
      expect(code).toContain('evaluateNode')
    })

    it('builds when an alias reaches the engine module through a link', async () => {
      const directory = project({
        ...FILES,
        'packages/dtos/engine.dto.ts': ENGINE_MODULE,
        'patient.dto.ts': PATIENT_MODULE.replace('./datatypes.dto.ts', '@acme/dtos/engine.dto.ts'),
        'main.ts': `${ENTRY.replace('./datatypes.dto.ts', './packages/dtos/engine.dto.ts')}\nexport { r4 } from 'fhirpath-ts/r4'`,
      })
      symlinkSync(join(directory, 'packages'), join(directory, 'node_modules/@acme'), 'dir')
      const { rows, code } = await bundle(directory, { dtos: '**/*.dto.ts' }, [
        { find: /^@acme\//, replacement: `${join(directory, 'node_modules/@acme')}/` },
      ])
      expect(rows).toMatchObject([{ id: 'amy' }, { id: 'sparse' }])
      expect(code).toContain('evaluateNode')
    })
  })

  // Each project runs, so the build must not refuse it: the bundler drops the call, or the value is not what its name suggests.
  it.each([
    [
      'a development branch that evaluates',
      ["import { fp } from './datatypes.dto.ts'", "if (import.meta.env.DEV) fp.evaluate('id', {})"],
    ],
    [
      'an unused export that evaluates',
      [
        "import { fp } from './datatypes.dto.ts'",
        "const audit = () => fp.evaluate('id', {})",
        'export type Audit = typeof audit',
      ],
    ],
    ['an option that is undefined', ['PatientRow.from([], { strict: import.meta.env.DEV ? true : undefined })']],
    [
      'a loop variable named as the import',
      [
        "import { r4 } from 'fhirpath-ts/r4'",
        "import { fp } from './datatypes.dto.ts'",
        "for (const fp of [r4]) fp.evaluate('id', {})",
        'export const engine = fp',
      ],
    ],
    [
      'a class from a factory outside the patterns, bound in a matched module',
      ["export { IdRow } from './ids.dto.ts'"],
    ],
  ])('builds %s', async (_, lines) => {
    const directory = project({
      ...FILES,
      'factory.ts': [
        "import { fp } from './datatypes.dto.ts'",
        "export const view = (path: string) => class Row extends fp.defineView('Patient') { value = this.column(path as never) }",
      ].join('\n'),
      'ids.dto.ts': "import { view } from './factory.ts'\nexport const IdRow = view('id')",
      'main.ts': [ENTRY, ...lines].join('\n'),
    })
    const { rows } = await bundle(directory)
    expect(rows).toMatchObject([{ id: 'amy' }, { id: 'sparse' }])
  })

  it('builds DTO modules that print while they load', async () => {
    const directory = project({
      ...FILES,
      'datatypes.dto.ts': `${ENGINE_MODULE}\nconsole.log('engine ready')`,
      // The engine in the bundle makes the build load the modules a second time.
      'main.ts': `${ENTRY}\nexport { r4 } from 'fhirpath-ts/r4'`,
    })
    const { rows, code } = await bundle(directory)
    expect(rows).toMatchObject([{ id: 'amy' }, { id: 'sparse' }])
    expect(code).toContain('evaluateNode')
  })

  it('fails the build when the patterns match no DTO class', async () => {
    const directory = project(FILES)
    await expect(bundle(directory, { dtos: ['main.ts', 'missing/*.ts'] })).rejects.toThrow(
      /no DTO class found in 1 module\(s\) matching main\.ts, missing\/\*\.ts/
    )
  })

  it('applies to builds, and to Vitest only when asked', () => {
    const plugin = precompileDtos({ dtos: '*.dto.ts' })
    expect(plugin.apply({}, { command: 'build' })).toBe(true)
    expect(plugin.apply({}, { command: 'serve' })).toBe(false)
    expect(precompileDtos({ dtos: '*.dto.ts', tests: true }).apply({}, { command: 'serve' })).toBe(true)
  })

  it('bundles a class made by a factory, which the module exports under another name', async () => {
    const directory = project({
      'views.dto.ts': FACTORY_MODULE,
      'main.ts': [
        "import Made, { Family, IdRow } from './views.dto.ts'",
        '',
        'export function rows(patients: unknown[]): unknown[] {',
        '  return [IdRow, Family, Made].map(view => view.from(patients as never).map(row => row.value))',
        '}',
      ].join('\n'),
    })
    const interpreted = await bundle(directory, false)
    const compiled = await bundle(directory)

    expect(compiled.rows).toEqual(interpreted.rows)
    expect(compiled.rows).toEqual([
      ['amy', 'sparse'],
      ['Shaw', undefined],
      ['Ames', undefined],
    ])
    expect(compiled.code).not.toContain('evaluateNode')
  })

  it('bundles classes whose engine and factory sit in modules that declare no class', async () => {
    const directory = project({
      'engine.dto.ts': [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        '',
        "export const fp = new FhirPathEngine({ model: r4Model, env: { official: 'official' } })",
      ].join('\n'),
      'factory.dto.ts': [
        "import { fp } from './engine.dto.ts'",
        '',
        'export function view(path: string) {',
        "  class Row extends fp.defineView('Patient') {",
        '    value = this.column(path as never)',
        '  }',
        '  return Row',
        '}',
      ].join('\n'),
      'rows.dto.ts': [
        "import { view } from './factory.dto.ts'",
        '',
        "export const IdRow = view('id')",
        "export const FamilyRow = view('name.where(use = %official).family')",
      ].join('\n'),
      'main.ts': [
        "import { FamilyRow, IdRow } from './rows.dto.ts'",
        '',
        'export function rows(patients: unknown[]): unknown[] {',
        '  return [IdRow, FamilyRow].map(view => view.from(patients as never).map(row => row.value))',
        '}',
      ].join('\n'),
    })
    const interpreted = await bundle(directory, false)
    const compiled = await bundle(directory)

    expect(compiled.rows).toEqual(interpreted.rows)
    expect(compiled.rows).toEqual([
      ['amy', 'sparse'],
      ['Shaw', undefined],
    ])
    expect(compiled.code).not.toContain('evaluateNode')
  })

  // `aliases.dto.ts` is read first and binds PatientRow too.
  it.each([
    ['only the module that declares it', "import { PatientRow } from './patient.dto.ts'"],
    ['the module that binds it again', "import { LegacyPatientRow as PatientRow } from './aliases.dto.ts'"],
  ])('bundles a class two modules bind, for an entry that imports %s', async (_, imported) => {
    const directory = project({
      ...FILES,
      'aliases.dto.ts': ALIAS_MODULE,
      'main.ts': ENTRY.replace("import { PatientRow } from './patient.dto.ts'", imported),
    })
    const interpreted = await bundle(directory, false)
    const compiled = await bundle(directory)

    expect(compiled.rows).toEqual(interpreted.rows)
    expect(compiled.rows).toMatchObject([{ name: 'Amy Valerie Shaw' }, { id: 'sparse' }])
    expect(compiled.code).not.toContain('evaluateNode')
  })

  // A DTO module reads `parseFhirJson` from the runtime and any other module from the engine
  // entry point. Both must record a number's text where the compiled column looks for it.
  it('reads the text parseFhirJson() keeps, from a DTO module and from another module', async () => {
    const text = '{"resourceType":"Observation","status":"final","code":{},"valueQuantity":{"value":80.50}}'
    const directory = project({
      'weight.dto.ts': [
        "import { parseFhirJson } from 'fhirpath-ts'",
        "import { r4 } from 'fhirpath-ts/r4'",
        '',
        "export class WeightRow extends r4.defineView('Observation') {",
        "  text = this.column('value.ofType(Quantity).value.toString()')",
        "  value = this.column('value.ofType(Quantity).value')",
        '}',
        '',
        'export const parsed = (text: string): WeightRow => WeightRow.from(parseFhirJson(text))',
      ].join('\n'),
      'main.ts': [
        "import { parseFhirJson } from 'fhirpath-ts'",
        '',
        "import { parsed, WeightRow } from './weight.dto.ts'",
        '',
        'export function rows(): unknown[] {',
        `  const text = ${JSON.stringify(text)}`,
        '  return [parsed(text), WeightRow.from(parseFhirJson(text)), WeightRow.from(JSON.parse(text))].map(row => ({ ...row }))',
        '}',
      ].join('\n'),
    })
    const interpreted = await bundle(directory, false)
    const compiled = await bundle(directory)

    expect(compiled.rows).toEqual(interpreted.rows)
    expect(compiled.rows).toEqual([
      { text: '80.50', value: 80.5 },
      { text: '80.50', value: 80.5 },
      { text: '80.5', value: 80.5 },
    ])
    expect(compiled.code).not.toContain('evaluateNode')
    expect(compiled.code).not.toContain('tokenize')
  })

  it('leaves other modules and other imports alone', async () => {
    const plugin = precompileDtos({ dtos: '*.dto.ts' })
    const context = { resolve: () => Promise.resolve({ id: '/resolved' }) } as never
    expect(plugin.transform.call(context, 'export {}', '/somewhere/else.ts')).toBeNull()
    await expect(plugin.resolveId.call(context, 'fhirpath-ts', '/somewhere/else.ts')).resolves.toBeNull()
    await expect(plugin.resolveId.call(context, 'fhirpath-ts', undefined)).resolves.toBeNull()
  })

  it('does not restart a watching Vitest for new files, such as a coverage report', () => {
    const listened: string[] = []
    const server = {
      config: { configFileDependencies: [] },
      watcher: { on: (event: string) => listened.push(event) },
      restart: () => Promise.resolve(),
    }
    const plugin = precompileDtos({ tests: true })
    plugin.configResolved.handler({ command: 'serve' })
    plugin.configureServer(server)
    expect(listened).toEqual([])
  })

  it('names a class it cannot compile as a whole', async () => {
    const directory = project({
      ...FILES,
      'datatypes.dto.ts': ENGINE_MODULE.replace("env: { official: 'official' },", "vars: { first: 'name.first()' },"),
    })
    await expect(bundle(directory)).rejects.toThrow(
      / {2}NameDto \(.*datatypes\.dto\.ts\): its engine declares 'vars', which are read against the caller's root\n/
    )
  })

  /** What a bundler passes each hook as `this`. */
  function hooks(resolved: { id: string } | null): {
    context: ThisParameterType<ReturnType<typeof precompileDtos>['buildStart']>
    warnings: string[]
  } {
    const warnings: string[] = []
    return {
      warnings,
      context: {
        error: message => {
          throw new Error(message)
        },
        warn: message => void warnings.push(message),
        resolve: () => Promise.resolve(resolved),
      },
    }
  }

  it('reads a module id that carries a query, and resolves engine imports to the internal runtime', async () => {
    const directory = project(FILES)
    const plugin = precompileDtos({ dtos: '*.dto.ts', cwd: directory })
    const { context } = hooks(null)
    plugin.buildStart.call(context)
    const file = join(directory, 'patient.dto.ts')
    expect(plugin.transform.call(context, 'export {}', `${file}?v=1`)?.code).toContain(
      '$fp_defineCompiled(PatientRow, '
    )
    const expectedRuntime = resolve(import.meta.dirname, '../precompiled/index.ts')
    await expect(plugin.resolveId.call(context, 'fhirpath-ts', `${file}?v=1`)).resolves.toBe(expectedRuntime)
    await expect(plugin.resolveId.call(context, 'fhirpath-ts/r4', file)).resolves.toBe(expectedRuntime)
    await expect(plugin.resolveId.call(context, 'virtual:fhirpath-ts/precompiled', file)).resolves.toBe(expectedRuntime)
    await expect(plugin.resolveId.call(context, './datatypes.dto.ts', file)).resolves.toBeNull()
    await expect(plugin.resolveId.call(context, '/absolute/other.ts', file)).resolves.toBeNull()
  })

  it('reads the patterns from the working directory by default', () => {
    const plugin = precompileDtos({ dtos: 'no-such-directory-for-precompile/*.dto.ts' })
    expect(() => {
      plugin.buildStart.call(hooks(null).context)
    }).toThrow(
      `no DTO class found in 0 module(s) matching no-such-directory-for-precompile/*.dto.ts under ${process.cwd()}`
    )
  })

  it('warns once per build when it keeps the engine', () => {
    const directory = project({
      ...FILES,
      'patient.dto.ts': PATIENT_MODULE.replace("this.column('%clinic')", "this.column('today()')"),
    })
    const plugin = precompileDtos({ dtos: '*.dto.ts', cwd: directory, onUnsupported: 'interpret' })
    const { context, warnings } = hooks(null)
    plugin.buildStart.call(context)
    expect(warnings).toEqual([
      expect.stringMatching(
        /1 expression\(s\) cannot be compiled:\n {2}PatientRow\.clinic .*\nEvery DTO module stays on the engine\./
      ),
    ])
    expect(plugin.transform.call(context, 'export {}', join(directory, 'patient.dto.ts'))).toBeNull()
  })
})

describe('precompileDtoModules', { timeout: 30_000 }, () => {
  it('returns the source to append to each module that declares a class', async () => {
    const directory = project(FILES)
    const result = await precompileDtoModules(['*.dto.ts', 'main.ts'], directory)
    expect(result.unsupported).toEqual([])
    expect(result.files.map(file => file.slice(directory.length + 1)).sort()).toEqual([
      'datatypes.dto.ts',
      'main.ts',
      'patient.dto.ts',
    ])
    // `main.ts` re-exports NameDto; the class is attached where it is declared.
    expect(result.classes.map(entry => `${entry.file.slice(directory.length + 1)}:${entry.dto}`).sort()).toEqual([
      'datatypes.dto.ts:NameDto',
      'datatypes.dto.ts:ResourceRow',
      'patient.dto.ts:PatientRow',
    ])
    // Every matched module reads the runtime; one that binds no class gets no source.
    expect(Object.keys(result.modules)).toEqual(result.files)
    expect(result.modules[join(directory, 'main.ts')]).toBe('')
    const appended = result.modules[join(directory, 'patient.dto.ts')] as string
    expect(appended).toContain('from "virtual:fhirpath-ts/precompiled";')
    expect(appended).toContain('$fp_defineCompiled(PatientRow, $ => {')
    // The inherited `id` column stays with ResourceRow.
    expect(appended).not.toContain('"id"')
  })

  it('reports a class whose base or called DTO the patterns leave out', async () => {
    const directory = project(FILES)
    const result = await precompileDtoModules(['patient.dto.ts'], directory)
    expect(result.modules).toEqual({})
    expect(result.unsupported.map(entry => `${entry.dto}: ${entry.reason}`).sort()).toEqual([
      'PatientRow: it needs NameDto, which no module matching the patterns exports',
      'PatientRow: it needs ResourceRow, which no module matching the patterns exports',
    ])
  })

  it('returns no module when a column cannot be compiled, and names its file', async () => {
    const directory = project({
      ...FILES,
      'patient.dto.ts': PATIENT_MODULE.replace("this.column('%clinic')", "this.column('today()')"),
    })
    const result = await precompileDtoModules(['*.dto.ts'], directory)
    expect(result.modules).toEqual({})
    expect(result.unsupported).toEqual([
      expect.objectContaining({
        dto: 'PatientRow',
        member: 'clinic',
        expression: 'today()',
        file: join(directory, 'patient.dto.ts'),
      }),
    ])
  })

  it('reports a class that is only re-exported', async () => {
    const directory = project({
      'base.ts': ENGINE_MODULE,
      'all.dto.ts': "export { NameDto } from './base.ts'",
    })
    const result = await precompileDtoModules(['*.dto.ts'], directory)
    expect(result.unsupported).toEqual([
      {
        dto: 'NameDto',
        member: undefined,
        expression: undefined,
        reason: 'it is exported here, but no module matching the patterns declares it as a top-level class or variable',
        span: undefined,
        file: join(directory, 'all.dto.ts'),
      },
    ])
  })

  it('attaches a class in the module that declares it, whichever module re-exports it', async () => {
    const directory = project({
      ...FILES,
      // Read before the modules it re-exports from.
      'all.dto.ts': [
        "export * from './patient.dto.ts'",
        "export * as datatypes from './datatypes.dto.ts'",
        "export { NameDto as Name } from './datatypes.dto.ts'",
      ].join('\n'),
    })
    const result = await precompileDtoModules(['*.dto.ts'], directory)
    expect(result.unsupported).toEqual([])
    expect(result.modules[join(directory, 'all.dto.ts')]).toBe('')
    expect(result.classes.map(entry => `${entry.file.slice(directory.length + 1)}:${entry.dto}`).sort()).toEqual([
      'datatypes.dto.ts:NameDto',
      'datatypes.dto.ts:ResourceRow',
      'patient.dto.ts:PatientRow',
    ])
  })

  // An application may import the declaring module and not the other, so both carry the columns.
  it.each([[['*.dto.ts']], [['patient.dto.ts', 'datatypes.dto.ts', 'aliases.dto.ts']]])(
    'attaches a class in every module that binds it, whatever the order of %j',
    async patterns => {
      const directory = project({ ...FILES, 'aliases.dto.ts': ALIAS_MODULE })
      const result = await precompileDtoModules(patterns, directory)
      expect(result.unsupported).toEqual([])
      expect(result.files.map(file => file.slice(directory.length + 1))).toEqual([
        'aliases.dto.ts',
        'datatypes.dto.ts',
        'patient.dto.ts',
      ])
      expect(result.modules[join(directory, 'aliases.dto.ts')]).toContain('$fp_defineCompiled(LegacyPatientRow, ')
      expect(result.modules[join(directory, 'patient.dto.ts')]).toContain('$fp_defineCompiled(PatientRow, ')
    }
  )

  it('attaches a class a factory made by the name its module binds it to', async () => {
    const directory = project({ 'views.dto.ts': FACTORY_MODULE })
    const result = await precompileDtoModules(['*.dto.ts'], directory)
    expect(result.unsupported).toEqual([])
    expect(result.classes.map(entry => entry.dto).sort()).toEqual(['FamilyRow', 'IdRow', 'Made'])
    const appended = result.modules[join(directory, 'views.dto.ts')] as string
    expect(appended).toContain('$fp_defineCompiled(IdRow, ')
    expect(appended).toContain('$fp_defineCompiled(FamilyRow, ')
    expect(appended).toContain('$fp_defineCompiled(Made, ')
    // The name inside the factory is not in the module's scope.
    expect(appended).not.toContain('$fp_defineCompiled(Row, ')
  })

  it('names a refused class as its module binds it', async () => {
    const directory = project({
      'views.dto.ts': FACTORY_MODULE.replace("view('id')", "view('today()')"),
    })
    const result = await precompileDtoModules(['*.dto.ts'], directory)
    expect(result.unsupported.map(entry => `${entry.dto}.${entry.member}`)).toEqual(['IdRow.value'])
  })

  it('reports a class its module gives no name', async () => {
    const view = ["import { r4 } from 'fhirpath-ts/r4'", "class Row extends r4.defineView('Patient') {", '}']
    const directory = project({
      'anonymous.dto.ts': [view[0], "export default class extends r4.defineView('Patient') {", '}'].join('\n'),
      'called.dto.ts': [...view, 'export default (() => Row)()'].join('\n'),
      'spread.dto.ts': [...view, 'export const { Other } = { Other: Row }'].join('\n'),
      // Gives the first one a name, but in another module's scope.
      'named.dto.ts': "export { default as Anonymous } from './anonymous.dto.ts'",
    })
    const result = await precompileDtoModules(['*.dto.ts'], directory)
    expect(result.modules).toEqual({})
    expect(
      result.unsupported.map(entry => `${entry.file.slice(directory.length + 1)} ${entry.dto}: ${entry.reason}`)
    ).toEqual([
      'anonymous.dto.ts default: it is a default export with no name in the module; declare it as a named class or a const',
      'called.dto.ts default: it is a default export with no name in the module; declare it as a named class or a const',
      'spread.dto.ts Other: it is exported here, but no module matching the patterns declares it as a top-level class or variable',
    ])
  })

  it('attaches a default export and a class expression by the name in scope', async () => {
    const directory = project({
      'named.dto.ts': [
        "import { r4 } from 'fhirpath-ts/r4'",
        "export default class PatientRow extends r4.defineView('Patient') {",
        "  id = this.column('id')",
        '}',
        "export const Other = class extends r4.defineView('Patient') {",
        "  gender = this.column('gender')",
        '}',
      ].join('\n'),
    })
    const result = await precompileDtoModules(['*.dto.ts'], directory)
    expect(result.unsupported).toEqual([])
    const appended = result.modules[join(directory, 'named.dto.ts')] as string
    expect(appended).toContain('$fp_defineCompiled(PatientRow, ')
    expect(appended).toContain('$fp_defineCompiled(Other, ')
  })
})

describe('precompileDtos on the development server', { timeout: 60_000 }, () => {
  let server: ViteDevServer | undefined
  let log: string[] = []

  beforeEach(() => {
    // Under Vitest, which also runs a Vite server, the plugin reads `tests` and not `dev`.
    vi.stubEnv('VITEST', undefined)
    log = []
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await server?.close()
    server = undefined
  })

  async function serve(
    directory: string,
    options?: Partial<PrecompileOptions>,
    plugins: Plugin[] = []
  ): Promise<ViteDevServer> {
    const record = (message: string): void => void log.push(message)
    server = await createServer({
      root: directory,
      configFile: false,
      customLogger: { ...createLogger('silent'), error: record, warn: record },
      appType: 'custom',
      server: { middlewareMode: true, ws: false },
      plugins: [precompileDtos({ dtos: '*.dto.ts', cwd: directory, ...options }), ...plugins],
    })
    return server
  }

  /** Waits until the watcher reports new files: one added while it still reads the project is not a change. */
  async function watching(from: ViteDevServer, directory: string): Promise<void> {
    let added = false
    from.watcher.once('add', () => (added = true))
    let probes = 0
    await vi.waitFor(
      () => {
        writeFileSync(join(directory, `probe-${probes++}.txt`), '')
        expect(added).toBe(true)
      },
      { timeout: 10_000, interval: 100 }
    )
  }

  /** The source of a module as the browser gets it. */
  async function served(from: ViteDevServer, name: string): Promise<string> {
    return (await from.environments.client.transformRequest(`/${name}`))?.code ?? ''
  }

  it('serves the browser the columns of a build, and renders on the server with the engine', async () => {
    const dev = await serve(project(FILES))
    const patient = await served(dev, 'patient.dto.ts')
    expect(patient).toMatch(/import \{.*\} from "[^"]*\/precompiled\/index\.ts"/)
    expect(patient).toContain('$fp_defineCompiled(PatientRow, ')
    expect(await served(dev, 'datatypes.dto.ts')).toMatch(
      /import \{ FhirPathEngine \} from "[^"]*\/precompiled\/index\.ts"/
    )

    const module = (await dev.ssrLoadModule('/main.ts')) as { rows(input: unknown[]): unknown }
    expect(module.rows(patients)).toMatchObject([{ id: 'amy', name: 'Amy Valerie Shaw' }, { id: 'sparse' }])
    const { fp } = (await dev.ssrLoadModule('/datatypes.dto.ts')) as {
      fp: { first(path: string, input: object): unknown }
    }
    expect(fp.first('id', { id: 'amy' })).toBe('amy')
    expect(dev.config.optimizeDeps.exclude).toContain('fhirpath-ts')
  })

  it('restarts when a DTO module, a module it imports, or a new DTO module changes', async () => {
    const directory = project({
      ...FILES,
      'paths.ts': "export const LOUD = 'id.shout()' as const",
      'patient.dto.ts': `import { LOUD } from './paths.ts'\n${PATIENT_MODULE.replace("'name.family.first().shout()'", 'LOUD')}`,
    })
    const dev = await serve(directory)
    const compiles = async (name: string, text: string): Promise<void> => {
      await vi.waitFor(async () => expect(await served(dev, name)).toContain(text), { timeout: 15_000, interval: 100 })
    }
    expect(await served(dev, 'patient.dto.ts')).not.toContain('"gender"')

    writeFileSync(join(directory, 'paths.ts'), "export const LOUD = 'gender.shout()' as const")
    await compiles('patient.dto.ts', '"gender"')
    writeFileSync(
      join(directory, 'patient.dto.ts'),
      PATIENT_MODULE.replace('name.family.first().shout()', 'language.shout()')
    )
    await compiles('patient.dto.ts', '"language"')
    writeFileSync(join(directory, 'aliases.dto.ts'), ALIAS_MODULE)
    await compiles('aliases.dto.ts', '$fp_defineCompiled(LegacyPatientRow, ')
  })

  it('keeps the running server while a changed DTO module does not compile', async () => {
    const directory = project(FILES)
    const dev = await serve(directory)
    writeFileSync(join(directory, 'patient.dto.ts'), PATIENT_MODULE.replace("'%clinic'", "'today()'"))
    await vi.waitFor(() => expect(log.join('\n')).toContain('the compiler does not translate today()'), 15_000)
    await expect(served(dev, 'patient.dto.ts')).rejects.toThrow('patient.dto.ts changed after the DTO columns were')

    writeFileSync(join(directory, 'patient.dto.ts'), PATIENT_MODULE.replace("'%clinic'", "'gender'"))
    await vi.waitFor(async () => expect(await served(dev, 'patient.dto.ts')).toContain('"gender"'), 15_000)
  })

  it('picks up a new DTO module that does not compile at first', async () => {
    const directory = project(FILES)
    const dev = await serve(directory)
    await watching(dev, directory)
    const file = join(directory, 'aliases.dto.ts')
    const source =
      "import { fp } from './datatypes.dto.ts'\nexport class NewRow extends fp.defineView('Patient') { id = this.column('idd') }"
    writeFileSync(file, source)
    await vi.waitFor(() => expect(log.join('\n')).toContain("'idd' is not defined"), 15_000)
    writeFileSync(file, source.replace("'idd'", "'id'"))
    await vi.waitFor(async () => expect(await served(dev, 'aliases.dto.ts')).toContain('$fp_defineCompiled(NewRow, '), {
      timeout: 15_000,
      interval: 100,
    })
  })

  it.each(['configResolved', 'buildStart'] as const)(
    'serves DTO modules that import a file another plugin writes in %s',
    async hook => {
      const directory = project({
        ...FILES,
        'patient.dto.ts': `import { LOUD } from './paths.ts'\n${PATIENT_MODULE.replace("'name.family.first().shout()'", 'LOUD')}`,
      })
      const generate = (): void => {
        writeFileSync(join(directory, 'paths.ts'), "export const LOUD = 'id.shout()' as const")
      }
      // A fresh clone has no file yet. A plugin that writes it later than this one compiles needs it from an earlier run.
      if (hook === 'buildStart') {
        generate()
      }
      const dev = await serve(directory, {}, [{ name: 'generator', [hook]: generate }])
      expect(await served(dev, 'patient.dto.ts')).toContain('$fp_defineCompiled(PatientRow, ')
    }
  )

  it('refuses to serve a DTO module with columns compiled from an older version of a file', async () => {
    const directory = project({
      ...FILES,
      'paths.ts': "export const LOUD = 'id.shout()' as const",
      'patient.dto.ts': `import { LOUD } from './paths.ts'\n${PATIENT_MODULE.replace("'name.family.first().shout()'", 'LOUD')}`,
    })
    const dev = await serve(directory)
    // As when `server.hmr` is false, or the change came while a restart had already read the file.
    await dev.watcher.close()
    writeFileSync(join(directory, 'paths.ts'), "export const LOUD = 'gender.shout()' as const")
    await expect(served(dev, 'patient.dto.ts')).rejects.toThrow('paths.ts changed after the DTO columns were compiled')
  })

  it('does not start on a DTO module that cannot be imported, and names it', async () => {
    const directory = project({ ...FILES, 'patient.dto.ts': "throw new Error('no clinic configured')" })
    await expect(serve(directory)).rejects.toThrow(
      /the DTO modules cannot be read:[^]*patient\.dto\.ts[^]*no clinic configured/
    )
  })

  it("warns and keeps the engine with onUnsupported: 'interpret'", async () => {
    const directory = project({ ...FILES, 'patient.dto.ts': PATIENT_MODULE.replace("'%clinic'", "'today()'") })
    const dev = await serve(directory, { onUnsupported: 'interpret' })
    expect(log).toEqual([expect.stringContaining('Every DTO module stays on the engine.')])
    expect(await served(dev, 'patient.dto.ts')).not.toContain('defineCompiled')
  })

  it('applies unless `dev` is false, and not to the preview server', () => {
    expect(precompileDtos().apply({}, { command: 'serve' })).toBe(true)
    expect(precompileDtos().apply({}, { command: 'serve', isPreview: true })).toBe(false)
    expect(precompileDtos({ dev: false }).apply({}, { command: 'serve' })).toBe(false)
    expect(precompileDtos({ dev: false }).apply({}, { command: 'build' })).toBe(true)
  })
})

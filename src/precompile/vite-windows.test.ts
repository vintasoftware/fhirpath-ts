import { expect, it, vi } from 'vitest'

import { RUNTIME_SPECIFIER } from './modules.ts'
import { precompileDtos } from './vite.ts'

/**
 * The plugin with the paths Node gives on Windows. The worker's answer is fixed, as its process runs on
 * this system. CI has no Windows job: after a change to how the plugin finds a module, run `vite.test.ts`
 * there once.
 */
const FILE = String.raw`C:\Users\RUNNER~1\app\patient.dto.ts`

vi.mock('node:path', async importOriginal => {
  const path = await importOriginal<typeof import('node:path')>()
  return { ...path.win32, default: path.win32 }
})
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const native = (file: string): string =>
    file.replaceAll('/', '\\').replace('c:', 'C:').replace('RUNNER~1', 'runneradmin')
  return { ...fs, existsSync: () => true, realpathSync: Object.assign((file: string) => file, { native }) }
})
vi.mock('node:child_process', () => ({
  spawnSync: () => ({
    status: 0,
    stderr: '',
    stdout: JSON.stringify({
      modules: { [FILE]: '/* columns */' },
      files: [FILE],
      dependencies: { [FILE]: {} },
      classes: [{ file: FILE, dto: 'PatientRow' }],
      unsupported: [],
    }),
  }),
}))

const context = {
  error: (message: string): never => {
    throw new Error(message)
  },
  warn: () => undefined,
  resolve: () => Promise.resolve(null),
}

it.each([
  'C:/Users/RUNNER~1/app/patient.dto.ts',
  'C:/Users/runneradmin/app/patient.dto.ts',
  'c:/Users/runneradmin/app/patient.dto.ts',
])('finds a compiled module by the id %s', async id => {
  const plugin = precompileDtos({ cwd: String.raw`C:\Users\RUNNER~1\app` })
  plugin.buildStart.call(context)
  expect(plugin.transform.call(context, 'source;', id)?.code).toBe('source;/* columns */')
  expect(plugin.transform.call(context, 'source;', id.replace('/app/', '/other/'))).toBeNull()
  const runtime = await plugin.resolveId.call(context, 'fhirpath-ts', id)
  expect(runtime).toMatch(/\/precompiled\/index\.ts$/)
  expect(await plugin.resolveId.call(context, RUNTIME_SPECIFIER, undefined)).toBe(runtime)
})

it('names the files Vite restarts its server for as Vite does', () => {
  vi.stubEnv('VITEST', undefined)
  const configFileDependencies: string[] = []
  precompileDtos({ cwd: 'C:/' }).configResolved.handler({ command: 'serve', configFileDependencies })
  vi.unstubAllEnvs()
  expect(configFileDependencies).toEqual(['C:/Users/RUNNER~1/app/patient.dto.ts'])
})

import { expect, it, vi } from 'vitest'

import { RUNTIME_SPECIFIER } from './modules.ts'
import { precompileDtos } from './vite.ts'

/** The plugin with the paths Node gives on Windows. The worker's answer is fixed, as its process runs on this system. */
const FILE = String.raw`C:\app\src\patient.dto.ts`

vi.mock('node:path', async importOriginal => {
  const path = await importOriginal<typeof import('node:path')>()
  return { ...path.win32, default: path.win32 }
})
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, realpathSync: { native: (file: string) => file } }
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

it('finds a compiled module by the id Vite gives it on Windows', async () => {
  const plugin = precompileDtos({ cwd: String.raw`C:\app` })
  plugin.buildStart.call(context)
  const id = 'C:/app/src/patient.dto.ts'
  expect(plugin.transform.call(context, 'source;', id)?.code).toBe('source;/* columns */')
  const runtime = await plugin.resolveId.call(context, 'fhirpath-ts', id)
  expect(runtime).toMatch(/\/precompiled\/index\.ts$/)
  expect(await plugin.resolveId.call(context, RUNTIME_SPECIFIER, undefined)).toBe(runtime)
})

it('names the files Vite restarts its server for as Vite does', () => {
  vi.stubEnv('VITEST', undefined)
  const configFileDependencies: string[] = []
  precompileDtos({ cwd: String.raw`C:\app` }).configResolved.handler({ command: 'serve', configFileDependencies })
  vi.unstubAllEnvs()
  expect(configFileDependencies).toEqual(['C:/app/src/patient.dto.ts'])
})

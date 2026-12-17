/**
 * The process the build plugin runs to compile DTO modules: importing them
 * runs their module code, which must not happen inside the bundler's own
 * process. Arguments are the working directory, then the module patterns. The
 * result is one JSON document on standard output (`PrecompiledModules`).
 */
/* v8 ignore file -- runs as a subprocess of the build plugin, which its own test exercises */
import { precompileDtoModules } from './modules.ts'

const [cwd, ...patterns] = process.argv.slice(2)
if (cwd === undefined || patterns.length === 0) {
  process.stderr.write('usage: worker <cwd> <pattern>...\n')
  process.exit(2)
}
const result = await precompileDtoModules(patterns, cwd)
process.stdout.write(JSON.stringify(result))

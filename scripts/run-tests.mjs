import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const testsDirectory = fileURLToPath(new URL('../dist/tests/', import.meta.url))

function discoverTests(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) return discoverTests(path)
      return entry.isFile() && entry.name.endsWith('.test.js') ? [path] : []
    })
    .sort()
}

const tests = discoverTests(testsDirectory)
if (tests.length === 0) {
  throw new Error(`No compiled tests found under ${testsDirectory}`)
}

// On Windows, concurrent process startup can exhaust the Git identity probe's 500 ms budget.
const args = ['--test']
if (process.platform === 'win32') {
  args.push(`--test-concurrency=${Math.min(4, availableParallelism())}`)
}
const result = spawnSync(process.execPath, [...args, ...tests], {
  stdio: 'inherit',
})

if (result.error) throw result.error
process.exitCode = result.status ?? 1

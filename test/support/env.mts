import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, parse } from 'node:path'
import { parseEnv } from 'node:util'

import { borrowedEnvFile } from './borrowedEnv.mts'

/** The nearest `name` in `from` or any directory above it, the way direnv finds the nearest `.envrc`. */
function findUp(name: string, from: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, name)
    if (existsSync(candidate)) return candidate
    if (dir === parse(dir).root) return undefined
  }
}

/**
 * Loads one dotenv file into `env`: a value that is already exported and not empty wins, and an empty value in the file never
 * shadows anything. A missing file is not an error (CI exports the variables and has no file).
 *
 * This is the test suite's own copy of `src/env.mts` on purpose: the suite must not stand on the code a mutant has changed.
 */
function loadEnvFile(path: string, env: NodeJS.ProcessEnv): void {
  for (const [name, value] of Object.entries(parseEnv(readFileSync(path, 'utf8')))) {
    if (value !== '' && (env[name] ?? '') === '') env[name] = value
  }
}

let loaded = false

/**
 * Loads the workspace's shared env file (the Redis and PostgreSQL variables of the integration tests) and this repo's own one
 * the way the workspace does, never overriding anything already exported. Found by walking up from the working directory, so it
 * works from the repo root and from Stryker's sandbox below it. Values are never printed.
 */
export function loadTestEnv(): void {
  if (loaded) return
  loaded = true

  for (const name of ['.env.shared', '.env']) {
    const borrowed = name === '.env' ? borrowedEnvFile(process.cwd()) : undefined
    const file = borrowed ?? findUp(name, process.cwd())
    if (file !== undefined) loadEnvFile(file, process.env)
  }
}

/** The value of a variable the integration tests cannot run without. Names the variable, never its value. */
export function requireEnv(name: string): string {
  loadTestEnv()
  const value = process.env[name]

  if (value === undefined || value === '') {
    throw new Error(
      `${name} is not set: the integration tests need it (see env.example; the workspace's shared env file carries it).`
    )
  }

  return value
}

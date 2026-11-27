import { existsSync, type PathLike, readFileSync } from 'node:fs'
import { dirname, join, parse } from 'node:path'
import { parseEnv } from 'node:util'

/** The nearest `name` in `from` or any directory above it, the way direnv finds the nearest `.envrc`. */
export function findUp(name: string, from: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, name)
    if (existsSync(candidate)) return candidate
    if (dir === parse(dir).root) return undefined
  }
}

/**
 * Loads one dotenv file into `env` the way the workspace layer does (`envrc`): a value that is already set and not empty
 * wins, and an empty value in the file never shadows anything. Returns the NAMES it set, never a value, so a caller can
 * report what it did without printing a secret. A missing file is not an error: CI and systemd set the variables directly.
 */
export function loadEnvFile(path: PathLike, env: NodeJS.ProcessEnv = process.env): string[] {
  let content: string

  try {
    content = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }

  const applied: string[] = []

  for (const [name, value] of Object.entries(parseEnv(content))) {
    if (value === '' || (env[name] ?? '') !== '') continue
    env[name] = value
    applied.push(name)
  }

  return applied
}

/**
 * The two files of the workspace layer, found by walking up from `from`: the shared one (`.env.shared`: Redis, `KEYGRIP_KEK`,
 * `DATABASE_URL`) and this repo's own (`.env`: `DSN`, `PORT`). Never overrides an exported value, so direnv, systemd and CI
 * keep winning. Only a local run needs it: the service reads its configuration from the process.
 */
export function loadEnvFiles(from: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): string[] {
  const applied: string[] = []

  for (const name of ['.env.shared', '.env']) {
    const file = findUp(name, from)
    if (file !== undefined) applied.push(...loadEnvFile(file, env))
  }

  return applied
}

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, parse } from 'node:path'

/**
 * The `.env` a linked worktree borrows: the one of the repository's main working tree, when the worktree has none of its own
 * (ADR-029 of the workspace). The rule is `.githooks/env-file.sh`, which the hooks and `qodana.sh` follow too; only a path comes
 * back from it, never a value. Undefined everywhere else: in a main working tree, in a worktree with its own file and outside a
 * git checkout. The working tree is found by walking up from `from`, so Stryker's sandbox below it works.
 */
export function borrowedEnvFile(from: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) {
      const rule = join(dir, '.githooks', 'env-file.sh')
      if (!existsSync(rule)) return undefined
      const path = execFileSync('bash', [rule, dir], { encoding: 'utf8' }).trim()
      return path === '' ? undefined : path
    }
    if (dir === parse(dir).root) return undefined
  }
}

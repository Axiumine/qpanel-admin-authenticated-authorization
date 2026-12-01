#!/usr/bin/env node
// gate-env: a setting a gate needs, and neither the shell nor an env file holds, may come from the owner's Infisical (ADR-041).
//
//   await fillGateEnv({ tree, env: process.env, names })        # test/support/gateEnv.mts, before a suite runs
//   node .githooks/gate-env.mjs NAME[,NAME…] -- command [arg…]  # qodana.sh
//   node .githooks/gate-env.mjs --configured                    # the hooks: exit 0 when the settings are there
//
// Infisical is asked only when one of the names has no value, and only when the INFISICAL_* settings are there, in the shell
// or in an env file. A value that is set wins. The folders are /shared and /<repository>, unless INFISICAL_SECRET_PATHS names
// others. Only names are ever printed. Without the settings nothing happens, which is how CI runs.
//
// Identical in every package repository: ./scripts/hooks-drift-check.sh of the root refuses a copy that differs.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, parse } from 'node:path'
import tls from 'node:tls'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseEnv } from 'node:util'

const CLIENT = '@thedoctorweb_agency/qpanel-common/config/infisical'

// Any one of them means somebody asked for Infisical: the client refuses a set with a gap in it.
const SETTINGS = [
  'INFISICAL_URL',
  'INFISICAL_CLIENT_ID',
  'INFISICAL_CLIENT_SECRET',
  'INFISICAL_PROJECT_ID',
  'INFISICAL_ENVIRONMENT'
]

// The nearest folder at or above `from` that holds `name`.
function holderOf(name, from) {
  for (let dir = from; ; dir = dirname(dir)) {
    if (existsSync(join(dir, name))) return dir
    if (dir === parse(dir).root) return undefined
  }
}

/**
 * What the shell exports, completed by the env files in the order the tests read them: the workspace's shared file, then the
 * one a linked worktree borrows from the main working tree (ADR-029), then the nearest `.env`. A value that is set wins, an
 * empty one never shadows anything.
 */
function settingsOf(tree, env) {
  const files = []
  const nearest = (name) => {
    const dir = holderOf(name, tree)
    if (dir !== undefined) files.push(join(dir, name))
  }

  nearest('.env.shared')
  const checkout = holderOf('.git', tree)
  if (checkout !== undefined) {
    const rule = join(checkout, '.githooks', 'env-file.sh')
    const borrowed = existsSync(rule) ? execFileSync('bash', [rule, checkout], { encoding: 'utf8' }).trim() : ''
    if (borrowed !== '') files.push(borrowed)
  }
  nearest('.env')

  const settings = { ...env }
  for (const file of files) {
    for (const [name, value] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) {
      if (!settings[name]) settings[name] = value
    }
  }
  return settings
}

const asksForInfisical = (settings) => SETTINGS.some((name) => settings[name])

/**
 * Sets in `env` each of `names` that the shell and the env files of `tree` leave without a value and Infisical holds. A value
 * an env file holds is not copied: whoever reads that file still does. Answers the names it set. Throws the client's
 * `InfisicalError` when the settings are incomplete or a secret cannot be had.
 */
export async function fillGateEnv({ tree, env, names, fetch = globalThis.fetch, print = console.error }) {
  const settings = settingsOf(tree, env)

  if (names.every((name) => settings[name]) || !asksForInfisical(settings)) return []

  // Node reads NODE_EXTRA_CA_CERTS only as it starts, and an env file is read long after that.
  const authority = settings.NODE_EXTRA_CA_CERTS
  if (authority) tls.setDefaultCACertificates([...tls.getCACertificates('default'), readFileSync(authority, 'utf8')])

  const { name } = JSON.parse(readFileSync(join(tree, 'package.json'), 'utf8'))
  // qpanel-common holds the client: its own source, not an installed copy of itself.
  const source = join(tree, 'src', 'config', 'infisical.mts')
  const client = await import(existsSync(source) ? pathToFileURL(source).href : CLIENT)
  const filled = { ...settings }
  const load = await client.loadInfisicalSecrets(filled, {
    names,
    secretPaths: ['/shared', `/${name.split('/').at(-1)}`],
    fetch
  })

  for (const loaded of load.loaded) env[loaded] = filled[loaded]
  print(client.describeInfisicalLoad(load))
  return load.loaded
}

const USAGE = 'usage: gate-env.mjs NAME[,NAME…] -- command [arg…] | gate-env.mjs --configured'

// An InfisicalError names settings and statuses and nothing else. Any other message could quote a value.
function describeFailure(error) {
  return error.name === 'InfisicalError' ? error.message : `${error.name} ${error.code ?? ''}`.trim()
}

async function main([first, separator, command, ...args]) {
  if (first === '--configured') return asksForInfisical(settingsOf(process.cwd(), process.env)) ? 0 : 1

  if (!first || separator !== '--' || !command) {
    console.error(USAGE)
    return 2
  }

  await fillGateEnv({ tree: process.cwd(), env: process.env, names: first.split(',') })
  // The command inherits this process's environment, which now holds what was fetched.
  return spawnSync(command, args, { stdio: 'inherit' }).status ?? 1
}

// Run, not imported.
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2)).catch((error) => {
    console.error(`gate-env: ${describeFailure(error)}`)
    return 1
  })
}

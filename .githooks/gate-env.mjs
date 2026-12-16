#!/usr/bin/env node
// gate-env: what a gate needs may come from the owner's Infisical, read with the official SDK, `@infisical/sdk` (ADR-055).
//
//   await fillGateEnv({ tree, env: process.env, names })        # test/support/gateEnv.mts, before a suite runs
//   node .githooks/gate-env.mjs NAME[,NAME…] -- command [arg…]  # qodana.sh
//   node .githooks/gate-env.mjs --configured                    # the hooks: exit 0 when the settings are there
//
// `QODANA_TOKEN` comes from Infisical and from nowhere else: a value in the shell or in an env file is dropped. Every other
// name is asked for only when neither the shell nor an env file holds it; a value that is set wins. Infisical is asked only
// when the INFISICAL_* settings are there, in the shell or in an env file, and without them nothing happens, which is how CI
// runs. The folders are /shared and /<repository>, unless INFISICAL_SECRET_PATHS names others. Only names are ever printed.
//
// Identical in every package repository: ./scripts/hooks-drift-check.sh of the root refuses a copy that differs.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, parse } from 'node:path'
import tls from 'node:tls'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'

// Names that Infisical alone may give.
const VAULT_ONLY = ['QODANA_TOKEN']

// Any one of them means somebody asked for Infisical: a set with a gap in it is refused.
const SETTINGS = [
  'INFISICAL_URL',
  'INFISICAL_CLIENT_ID',
  'INFISICAL_CLIENT_SECRET',
  'INFISICAL_PROJECT_ID',
  'INFISICAL_ENVIRONMENT'
]

// A message names settings, names and statuses, never a value.
class InfisicalError extends Error {
  constructor(message) {
    super(message)
    this.name = 'InfisicalError'
  }
}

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

/** The settings checked, and the folders to read, in order. */
function vaultOf(settings, tree) {
  const missing = SETTINGS.filter((name) => !settings[name])
  if (missing.length > 0) throw new InfisicalError(`Missing environment variables: ${missing.join(', ')}`)

  const url = URL.parse(settings.INFISICAL_URL)
  if (url?.protocol !== 'https:') throw new InfisicalError('Not an https URL: INFISICAL_URL')

  const { name } = JSON.parse(readFileSync(join(tree, 'package.json'), 'utf8'))
  const listed = settings.INFISICAL_SECRET_PATHS
  const paths = listed ? listed.split(',').map((path) => path.trim()) : ['/shared', `/${name.split('/').at(-1)}`]
  if (!paths.every((path) => path.startsWith('/'))) {
    throw new InfisicalError('Not a comma-separated list of folders, each starting with "/": INFISICAL_SECRET_PATHS')
  }

  return { origin: url.origin, paths }
}

/** The failure of a request that got no answer: Node's code for it, never its message, which quotes the address. */
function unreachable(error) {
  const code = error.cause?.code ?? error.name
  const hint = /CERT|VERIFY/.test(code) ? '. Check its certificate and NODE_EXTRA_CA_CERTS' : ''
  return new InfisicalError(`Infisical cannot be reached (${code})${hint}`)
}

/** Every secret of the folders, by name. A later folder wins, its own secrets over what it imports; an empty value never shadows. */
async function readVault(settings, { origin, paths }) {
  const { InfisicalSDK } = await import('@infisical/sdk')
  const realFetch = globalThis.fetch
  let failure

  // The SDK calls the global `fetch` and would follow a redirect, which carries the identity's credential with it: refused
  // here. It is also where the reason of a failure is read, without the SDK's message, which quotes the address.
  globalThis.fetch = async (url, init) => {
    try {
      const response = await realFetch(url, { ...init, redirect: 'error' })
      failure = response.ok ? undefined : new InfisicalError(`Infisical refused a request: HTTP ${response.status}`)
      return response
    } catch (error) {
      failure = unreachable(error)
      throw error
    }
  }

  try {
    const client = new InfisicalSDK({ siteUrl: origin })
    await client.auth().universalAuth.login({
      clientId: settings.INFISICAL_CLIENT_ID,
      clientSecret: settings.INFISICAL_CLIENT_SECRET
    })

    const found = new Map()
    for (const secretPath of paths) {
      const { secrets, imports = [] } = await client.secrets().listSecrets({
        environment: settings.INFISICAL_ENVIRONMENT,
        projectId: settings.INFISICAL_PROJECT_ID,
        secretPath,
        includeImports: true
      })
      for (const entry of [...imports.flatMap((imported) => imported.secrets), ...secrets]) {
        if (entry.secretValue !== '') found.set(entry.secretKey, entry)
      }
    }
    return found
  } catch (error) {
    // The message of an error is never kept: it could quote a value or the address.
    throw failure ?? new InfisicalError(`Infisical answered with something unexpected (${error.name})`)
  } finally {
    globalThis.fetch = realFetch
  }
}

const listOf = (names) => (names.length === 0 ? 'none' : names.join(', '))

/**
 * Sets in `env` each of `names` that Infisical holds and that the shell and the env files of `tree` leave without a value,
 * or that Infisical alone may give. A value an env file holds is not copied: whoever reads that file still does. Answers the
 * names it set. Throws an `InfisicalError` when the settings are incomplete or Infisical cannot be read.
 */
export async function fillGateEnv({ tree, env, names, print = console.error }) {
  const vaultOnly = names.filter((name) => VAULT_ONLY.includes(name))
  for (const name of vaultOnly) delete env[name]

  const settings = settingsOf(tree, env)
  for (const name of vaultOnly) delete settings[name]

  if (names.every((name) => settings[name]) || !asksForInfisical(settings)) return []

  // Node reads NODE_EXTRA_CA_CERTS only as it starts, and an env file is read long after that.
  const authority = settings.NODE_EXTRA_CA_CERTS
  if (authority) tls.setDefaultCACertificates([...tls.getCACertificates('default'), readFileSync(authority, 'utf8')])

  const found = await readVault(settings, vaultOf(settings, tree))
  const loaded = []
  const kept = []

  for (const name of names) {
    const entry = found.get(name)
    if (entry === undefined) continue
    if (settings[name]) {
      kept.push(name)
      continue
    }
    if (entry.secretValueHidden === true) {
      throw new InfisicalError(`Infisical hides the value of ${name}: let the identity read secret values`)
    }
    env[name] = entry.secretValue
    loaded.push(name)
  }

  print(`Infisical: loaded ${listOf(loaded)}; already set, left as they are: ${listOf(kept)}`)
  return loaded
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

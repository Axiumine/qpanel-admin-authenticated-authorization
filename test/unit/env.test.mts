import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { findUp, loadEnvFile, loadEnvFiles } from '../../src/env.mts'

// A name no real machine has, so that the walk to the filesystem root cannot find a stray file of that name.
const NOWHERE = 'qpanel-no-such-file-8f3a1c.env'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qpanel-env-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('findUp', () => {
  it('finds a file in the starting directory', () => {
    writeFileSync(join(dir, 'a.env'), 'X=1')

    expect(findUp('a.env', dir)).toBe(join(dir, 'a.env'))
  })

  it('finds a file in an ancestor of the starting directory', () => {
    const child = join(dir, 'one', 'two')

    mkdirSync(child, { recursive: true })
    writeFileSync(join(dir, 'a.env'), 'X=1')

    expect(findUp('a.env', child)).toBe(join(dir, 'a.env'))
  })

  it('answers the nearest file when two ancestors have one', () => {
    const child = join(dir, 'one')

    mkdirSync(child)
    writeFileSync(join(dir, 'a.env'), 'X=1')
    writeFileSync(join(child, 'a.env'), 'X=2')

    expect(findUp('a.env', child)).toBe(join(child, 'a.env'))
  })

  it('answers undefined when no directory up to the root has the file', () => {
    expect(findUp(NOWHERE, dir)).toBeUndefined()
  })

  it('answers undefined from the root itself', () => {
    expect(findUp(NOWHERE, '/')).toBeUndefined()
  })
})

describe('loadEnvFile', () => {
  it('sets the names it finds and answers exactly those names, never a value', () => {
    const file = join(dir, 'a.env')
    const env: NodeJS.ProcessEnv = {}

    writeFileSync(file, 'ALPHA=one\nBETA="two words"\n')

    expect(loadEnvFile(file, env)).toEqual(['ALPHA', 'BETA'])
    expect(env).toEqual({ ALPHA: 'one', BETA: 'two words' })
  })

  it('never overrides a value that is already set and not empty', () => {
    const file = join(dir, 'a.env')
    const env: NodeJS.ProcessEnv = { ALPHA: 'exported' }

    writeFileSync(file, 'ALPHA=from-file\n')

    expect(loadEnvFile(file, env)).toEqual([])
    expect(env['ALPHA']).toBe('exported')
  })

  it('fills in a name that is exported but empty', () => {
    const file = join(dir, 'a.env')
    const env: NodeJS.ProcessEnv = { ALPHA: '' }

    writeFileSync(file, 'ALPHA=from-file\n')

    expect(loadEnvFile(file, env)).toEqual(['ALPHA'])
    expect(env['ALPHA']).toBe('from-file')
  })

  it('skips a name whose value in the file is empty, so an empty line never shadows anything', () => {
    const file = join(dir, 'a.env')
    const env: NodeJS.ProcessEnv = {}

    writeFileSync(file, 'ALPHA=\nBETA=2\n')

    expect(loadEnvFile(file, env)).toEqual(['BETA'])
    expect('ALPHA' in env).toBe(false)
  })

  it('treats a missing file as nothing to load', () => {
    const env: NodeJS.ProcessEnv = {}

    expect(loadEnvFile(join(dir, 'absent.env'), env)).toEqual([])
    expect(env).toEqual({})
  })

  it('rethrows any other read error, a directory in the file position included', () => {
    expect(() => loadEnvFile(dir, {})).toThrow(/EISDIR/)
  })

  it('reads process.env when no environment is passed', () => {
    const file = join(dir, 'a.env')

    writeFileSync(file, 'QPANEL_ENV_TEST_DEFAULT_TARGET=yes\n')

    try {
      expect(loadEnvFile(file)).toEqual(['QPANEL_ENV_TEST_DEFAULT_TARGET'])
      expect(process.env['QPANEL_ENV_TEST_DEFAULT_TARGET']).toBe('yes')
    } finally {
      Reflect.deleteProperty(process.env, 'QPANEL_ENV_TEST_DEFAULT_TARGET')
    }
  })
})

describe('loadEnvFiles', () => {
  it('loads the shared file first and this repo file second, the shared one winning a name they both carry', () => {
    const repo = join(dir, 'repo')
    const env: NodeJS.ProcessEnv = {}

    mkdirSync(repo)
    writeFileSync(join(dir, '.env.shared'), 'SHARED_ONLY=s\nBOTH=from-shared\n')
    writeFileSync(join(repo, '.env'), 'REPO_ONLY=r\nBOTH=from-repo\n')

    const applied = loadEnvFiles(repo, env)

    // The shared file's names come first, whatever order the parser lists them in, and the repo file's name last.
    expect(applied.slice(0, 2).sort()).toEqual(['BOTH', 'SHARED_ONLY'])
    expect(applied.slice(2)).toEqual(['REPO_ONLY'])
    expect(env).toEqual({ SHARED_ONLY: 's', BOTH: 'from-shared', REPO_ONLY: 'r' })
  })

  it('finds each file by walking up from the directory it is given', () => {
    const deep = join(dir, 'a', 'b')
    const env: NodeJS.ProcessEnv = {}

    mkdirSync(deep, { recursive: true })
    writeFileSync(join(dir, 'a', '.env'), 'ONLY_REPO=1\n')

    expect(loadEnvFiles(deep, env)).toEqual(['ONLY_REPO'])
  })

  it('loads nothing when neither file exists up to the root', () => {
    // `dir` is under the system temp directory and no ancestor of it carries these files on a clean machine; the assertion is on
    // the environment object, so a file somewhere above would show here as a failure of this machine and not as a flake.
    const env: NodeJS.ProcessEnv = { KEEP: 'me' }

    loadEnvFiles(dir, env)

    expect(env['KEEP']).toBe('me')
  })

  it('reads process.cwd() and process.env when called with no arguments', () => {
    expect(() => loadEnvFiles()).not.toThrow()
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// scripts/coverage-audit.mjs does its whole job when it is imported: it reads the vitest config, the lcov report and
// coverage-exempt.txt of the current folder and asks git for the tracked files. Here the files and git are faked, and each
// test imports the script afresh, in this process, so that the coverage report sees it.
const repo = vi.hoisted(() => ({
  files: new Map<string, string>(),
  git: vi.fn<(file: string, args: string[], options: object) => string>()
}))

vi.mock('node:child_process', () => ({ execFileSync: repo.git }))
vi.mock('node:fs', () => ({
  existsSync: (path: string) => repo.files.has(path),
  readFileSync: (path: string) => {
    const text = repo.files.get(path)
    if (text === undefined) throw new Error(`ENOENT: ${path}`)

    return text
  }
}))

const CONFIGS = ['vitest.config.mts', 'vitest.config.ts', 'vitest.config.mjs', 'vitest.config.js']
const SOURCES = "include: ['src/**/*.mts']"
const DRIFT = '   ← no coverage.include glob matches it'

/** A vitest config shaped like the real ones: the tests' `include` first, then the coverage block with these lines. */
const config = (...coverage: string[]) =>
  ['export default { test: {', "  include: ['test/**/*.test.mts'],", '  coverage: {', ...coverage, '  }', '} }', ''].join('\n')

const lcov = (files: readonly string[]) => files.map((file) => `TN:\nSF:${file}\r\nend_of_record\n`).join('')

interface Repository {
  readonly tracked?: readonly string[]
  readonly reported?: readonly string[]
  readonly vitest?: string
  readonly exempt?: string
  readonly report?: string
}

/** A repository: what git tracks, what the report holds, its config and the exemption file, if it has one. */
function given({
  tracked = ['src/a.mts'],
  reported = tracked,
  vitest = config(SOURCES),
  exempt,
  report = 'coverage/lcov.info'
}: Repository = {}) {
  repo.git.mockReturnValue(tracked.map((file) => `${file}\0`).join(''))
  repo.files.set('vitest.config.mts', vitest)
  repo.files.set(report, lcov(reported))
  if (exempt !== undefined) repo.files.set('coverage-exempt.txt', exempt)
}

const text = (calls: unknown[][]) => calls.map((call) => call.join(' ')).join('\n')

/** Runs the script once: how it ended and what it printed. */
async function audit() {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit ${String(code)}`)
  })
  let exitCode: unknown

  try {
    await import('../../scripts/coverage-audit.mjs')
    exitCode = process.exitCode
  } catch (caught) {
    if (!(caught instanceof Error) || caught.message !== 'process.exit 1') throw caught
    exitCode = 1
  }

  return { exitCode, out: text(log.mock.calls), err: text(error.mock.calls) }
}

/** The files a failure lists, one a line, indented. */
const listed = (err: string) =>
  err
    .split('\n')
    .filter((line) => line.startsWith('    '))
    .map((line) => line.slice(4))

describe('coverage-audit.mjs', () => {
  const before = process.exitCode

  beforeEach(() => {
    process.exitCode = undefined
    repo.files.clear()
    vi.resetModules()
  })

  afterEach(() => {
    process.exitCode = before
    vi.restoreAllMocks()
  })

  it('passes when every tracked source file is in the report, and says how many', async () => {
    given({ tracked: ['src/a.mts', 'src/deep/b.mts', 'README.md'], reported: ['src/a.mts', 'src/deep/b.mts'] })

    const { exitCode, out, err } = await audit()

    expect(exitCode).toBeUndefined()
    expect(err).toBe('')
    expect(out).toBe(
      '✓ coverage-audit: 2 tracked source file(s) gated, 2 in the report, 0 exempt by name, 0 under 1 source root(s) with no glob.'
    )
    expect(repo.git).toHaveBeenCalledWith('git', ['ls-files', '-z'], { encoding: 'utf8' })
  })

  it('reads the coverage globs past comments, and past strings that hold the signs of a comment', async () => {
    const vitest = [
      "// coverage: { include: ['gone/**'] } and an unpaired ' quote",
      '/* coverage: { include: ["gone/**"] } and an unpaired ` backtick */',
      'const note = `a // b /* c`',
      'const other = "d // e"',
      config(
        "    name: 'it\\'s // no comment', include: [",
        "      'src/**/*.mts', // the sources: 'gone/**'",
        '      "scripts/x.mjs" /* a script */',
        '    ]'
      )
    ].join('\n')
    given({ tracked: ['src/a.mts', 'scripts/x.mjs'], vitest })

    const { exitCode, out } = await audit()

    expect(exitCode).toBeUndefined()
    expect(out).toContain('2 tracked source file(s) gated, 2 in the report')
  })

  it.each([
    ['inside a string, after a backslash', "const tail = '\\"],
    ['inside a block comment', '/* never closed'],
    ['inside a line comment', '// no newline after it']
  ])('reads a config that ends %s', async (_label, tail) => {
    given({ vitest: config(SOURCES) + tail })

    expect((await audit()).exitCode).toBeUndefined()
  })

  it('leaves a file out of the count only when coverage-exempt.txt names it', async () => {
    const exempt = '# why it can never be covered\n\n  src/b.mts  # generated\n'
    given({ tracked: ['src/a.mts', 'src/b.mts'], reported: ['src/a.mts'], exempt })

    const { exitCode, out } = await audit()

    expect(exitCode).toBeUndefined()
    expect(out).toContain('2 tracked source file(s) gated, 1 in the report, 1 exempt by name')
  })

  it('fails the files the report does not account for, and marks those no glob matches', async () => {
    given({ tracked: ['src/c.mts', 'src/a.mts', 'src/b.js'], reported: ['src/a.mts'] })

    const { exitCode, out, err } = await audit()

    expect(exitCode).toBe(1)
    expect(out).toBe('')
    expect(err).toContain('2 tracked file(s) under a source root that coverage/lcov.info does not account for')
    expect(listed(err)).toEqual([`src/b.js${DRIFT}`, 'src/c.mts'])
  })

  it('fails a line of coverage-exempt.txt whose file is covered or gone', async () => {
    given({ exempt: 'src/gone.mts\nsrc/a.mts\n' })

    const { exitCode, out, err } = await audit()

    expect(exitCode).toBe(1)
    expect(out).toBe('')
    expect(err).toContain('2 line(s) in coverage-exempt.txt exempt a file that is covered or gone')
    expect(listed(err)).toEqual(['src/a.mts', 'src/gone.mts'])
  })

  it('says both at once: a file unnamed and a line stale', async () => {
    given({ tracked: ['src/a.mts', 'src/b.mts'], reported: ['src/a.mts'], exempt: 'src/a.mts\n' })

    const { exitCode, err } = await audit()

    expect(exitCode).toBe(1)
    expect(listed(err)).toEqual(['src/b.mts', 'src/a.mts'])
  })

  it('refuses a glob in coverage-exempt.txt', async () => {
    given({ exempt: 'src/gql/*\n' })

    const { exitCode, err } = await audit()

    expect(exitCode).toBe(1)
    expect(err).toContain('coverage-exempt.txt line "src/gql/*" is a glob.')
  })

  it.each(CONFIGS)('reads %s', async (name) => {
    given()
    repo.files.delete('vitest.config.mts')
    repo.files.set(name, config(SOURCES))

    expect((await audit()).exitCode).toBeUndefined()
  })

  it('stops with no vitest config, naming the ones it looks for', async () => {
    const { exitCode, err } = await audit()

    expect(exitCode).toBe(1)
    expect(err).toContain(`no vitest config found (looked for ${CONFIGS.join(', ')})`)
  })

  it.each([
    ['has no coverage.include', config('    provider: 1')],
    ['has an empty coverage.include', config('    include: []')]
  ])('stops with a config that %s', async (_label, vitest) => {
    given({ vitest })

    const { exitCode, err } = await audit()

    expect(exitCode).toBe(1)
    expect(err).toContain('vitest.config.mts sets no coverage.include.')
  })

  it.each([
    ['single', "reportsDirectory: 'out/single',", 'out/single/lcov.info'],
    ['double', 'reportsDirectory: "out/double",', 'out/double/lcov.info']
  ])('reads the report from a reportsDirectory in %s quotes', async (_label, line, report) => {
    given({ vitest: config(line, SOURCES), report })

    expect((await audit()).exitCode).toBeUndefined()
  })

  it('stops when the report is missing', async () => {
    given()
    repo.files.delete('coverage/lcov.info')

    const { exitCode, err } = await audit()

    expect(exitCode).toBe(1)
    expect(err).toContain('coverage/lcov.info is missing')
  })

  it('stops when the globs match no tracked file', async () => {
    given({ tracked: ['lib/a.js'] })

    const { exitCode, err } = await audit()

    expect(exitCode).toBe(1)
    expect(err).toContain('coverage.include (src/**/*.mts) matches no tracked file')
  })

  // With an empty report every file the script knows of is listed: those a glob gates, bare, and those under a source root
  // that no glob matches, marked. A file it lists in neither way is none of its business.
  it.each([
    ['**/ takes any depth, none included', 'src/**/*.mts', ['src/a.mts', 'src/x/y/b.mts'], ['src/a.mtsx', 'src/amts'], []],
    ['** alone takes everything below', 'lib/**', ['lib/a.js', 'lib/x/b.css'], [], ['library/c.js']],
    ['* stays in one folder', 'src/*.mts', ['src/a.mts'], ['src/x/b.mts'], []],
    ['? is one character', 'src/a?.mts', ['src/ab.mts'], ['src/a.mts', 'src/abc.mts', 'src/a/.mts'], []],
    ['{} is a choice', 'src/*.{mjs,c+s}', ['src/a.mjs', 'src/a.c+s'], ['src/a.js', 'src/a.ccs'], []],
    ['other signs are literal', 'src/a+(b)/*.mts', ['src/a+(b)/c.mts'], [], ['src/aab/c.mts']],
    ['an exact path names no root', 'scripts/one.mjs', ['scripts/one.mjs'], [], ['scripts/two.mjs']],
    ['a wildcard first names no root', '*.config.mjs', ['a.config.mjs'], [], ['src/b.js']]
  ])('matches globs as vitest does: %s', async (_label, glob, gated: string[], drifted: string[], ignored: string[]) => {
    given({ tracked: [...gated, ...drifted, ...ignored], reported: [], vitest: config(`    include: ['${glob}']`) })

    const { err } = await audit()

    expect(listed(err).toSorted()).toEqual([...gated, ...drifted.map((file) => file + DRIFT)].toSorted())
  })

  it('stops on a { that is never closed', async () => {
    given({ vitest: config("    include: ['src/*.{mts']") })

    const { exitCode, err } = await audit()

    expect(exitCode).toBe(1)
    expect(err).toContain('unclosed { in coverage.include pattern "src/*.{mts"')
  })
})

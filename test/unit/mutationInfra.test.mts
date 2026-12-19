import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { inspectReport, main, REPORT_PATH } from '../../scripts/mutation-infra.mjs'
import stryker from '../../stryker.config.mjs'

const ENTRY = fileURLToPath(new URL('../../scripts/mutation-infra-check.mjs', import.meta.url))

interface Outcome {
  readonly status: string
  readonly statusReason?: string
}

/** A mutation testing report holding these mutants, one a line of one file, in the shape Stryker's JSON reporter writes. */
function report(...outcomes: Outcome[]) {
  const mutants = outcomes.map((outcome, index) => ({
    mutatorName: 'StringLiteral',
    location: { start: { line: index + 1, column: 7 } },
    ...outcome
  }))

  return { files: { 'src/app.mts': { mutants } } }
}

const killed = (statusReason: string): Outcome => ({ status: 'Killed', statusReason })
const causes = (outcome: Outcome) => inspectReport(report(outcome)).failures.map((failure) => failure.kind)

const CONNECTIONS = 'too many connections (53300)'
const SLOTS = 'no connection slot left (53300)'
const TIMEOUT = 'statement or lock timeout (57014, 55P03)'
const SERVER = 'server stopping or starting (57P01 to 57P03)'
const NETWORK = 'connection lost or refused'
const SQLSTATE = 'an infrastructure SQLSTATE'

describe('inspectReport, a killed mutant', () => {
  // Label, kind, the reason Stryker keeps: the message of the first error of the first test that failed.
  it.each([
    ['role limit, English', CONNECTIONS, 'too many connections for role "qpanel_test_app"'],
    ['role limit, Italian', CONNECTIONS, 'troppe connessioni per il ruolo "qpanel_test_app"'],
    ['database limit, English', CONNECTIONS, 'too many connections for database "qpanel_test"'],
    ['database limit, Italian', CONNECTIONS, 'troppe connessioni al database "qpanel_test"'],
    ['server limit, English', CONNECTIONS, 'sorry, too many clients already'],
    ['server limit, Italian', CONNECTIONS, 'spiacente, troppi client già connessi'],
    ['reserved slots, English', SLOTS, 'remaining connection slots are reserved for roles with the SUPERUSER attribute'],
    [
      'reserved slots, Italian',
      SLOTS,
      'i rimanenti slot di connessione sono riservati a connessioni di superutenti non di replica'
    ],
    ['statement timeout, English', TIMEOUT, 'canceling statement due to statement timeout'],
    ['statement timeout, Italian', TIMEOUT, "annullamento dell'istruzione a causa di timeout"],
    ['lock timeout, English', TIMEOUT, 'canceling statement due to lock timeout'],
    ['lock timeout, Italian', TIMEOUT, "annullamento dell'istruzione a causa di timeout di lock"],
    ['terminated, English', SERVER, 'terminating connection due to administrator command'],
    ['crash, English', SERVER, 'terminating connection because of crash of another server process'],
    ['starting, English', SERVER, 'the database system is starting up'],
    ['stopping, English', SERVER, 'the database system is shutting down'],
    ['not yet accepting, English', SERVER, 'the database system is not yet accepting connections'],
    ['terminated, Italian', SERVER, "interruzione della connessione su comando dell'amministratore"],
    ['crash, Italian', SERVER, 'la connessione è stata terminata a causa del crash di un altro processo del server'],
    ['protocol, Italian', SERVER, 'la connessione verrà terminata perché la sincronizzazione del protocollo è stata persa'],
    ['idle session, Italian', SERVER, 'terminazione della connessione a causa del timeout della sessione inattiva'],
    ['signal, Italian', SERVER, 'terminazione a causa di un segnale SIGQUIT imprevisto'],
    ['starting, Italian', SERVER, 'il database si sta avviando'],
    ['stopping, Italian', SERVER, 'il database si sta spegnendo'],
    ['not yet accepting, Italian', SERVER, 'il sistema di database non accetta ancora connessioni'],
    ['pg socket', NETWORK, 'Connection terminated unexpectedly'],
    ['pg pool wait', NETWORK, 'timeout exceeded when trying to connect'],
    ['refused', NETWORK, 'connect ECONNREFUSED 127.0.0.1:5432'],
    ['reset', NETWORK, 'read ECONNRESET'],
    ['broken pipe', NETWORK, 'write EPIPE'],
    ['connect timeout', NETWORK, 'connect ETIMEDOUT 192.0.2.1:5432'],
    ['no route', NETWORK, 'connect EHOSTUNREACH 192.0.2.1:5432'],
    ['no network', NETWORK, 'connect ENETUNREACH 192.0.2.1:5432'],
    ['resolver busy', NETWORK, 'getaddrinfo EAI_AGAIN postgres.example'],
    ['redis socket', NETWORK, 'Socket closed unexpectedly'],
    ['redis cluster', NETWORK, 'CLUSTERDOWN The cluster is down'],
    ['redis connect', NETWORK, 'Connection timeout'],
    ['error class in front', CONNECTIONS, 'error: sorry, too many clients already'],
    ['SQLSTATE 53300', SQLSTATE, 'the server refused (SQLSTATE 53300)'],
    ['SQLSTATE 57014', SQLSTATE, 'SQLSTATE: 57014'],
    ['SQLSTATE 55P03', SQLSTATE, 'SQLSTATE 55P03'],
    ['SQLSTATE 57P03', SQLSTATE, 'SQLSTATE=57P03']
  ])('is the infrastructure: %s', (_label, kind, reason) => {
    expect(causes(killed(reason))).toEqual([kind])
  })

  it.each([
    [
      'a rejection of another kind',
      "expected [Function] to throw error matching /^No Keygrip/ but got 'troppe connessioni per il ruolo'"
    ],
    ['the same in double quotes', 'expected [Function] to throw error matching /x/ but got "connect ECONNREFUSED 127.0.0.1:1"'],
    ['a promise that rejected', 'promise rejected "error: sorry, too many clients already { …(3) }" instead of resolving'],
    [
      'an object that did not match',
      "expected error: canceling statement due to statement timeout to match object { code: 'x' }"
    ],
    ['the same in a list', 'expected [Error: Connection terminated unexpectedly] to deeply equal []']
  ])('is the infrastructure when an assertion meets its error: %s', (_label, reason) => {
    expect(causes(killed(reason))).toHaveLength(1)
  })

  it.each([
    [
      'an assertion quoting the message it expects',
      `expected "vi.fn()" to be called once with arguments: [ 'PostgreSQL pool error: Error: terminating connection due to administrator command' ]`
    ],
    ['an assertion quoting it first', "expected 'terminating connection due to administrator command' to be 'x'"],
    ['a message that only mentions it', 'the pool said: too many connections for role "x"'],
    ['a test that timed out', 'Test timed out in 30000ms.'],
    ['a constraint', 'un valore chiave duplicato viola il vincolo univoco "admin_pkey"'],
    ['a host that never exists, which the unit tests use', 'getaddrinfo ENOTFOUND db.invalid'],
    ['a client the code closed', 'The client is closed'],
    ['another SQLSTATE', 'SQLSTATE 23505'],
    ['an assertion about a status', 'expected 500 to be 200 // Object.is equality'],
    ['nothing', '']
  ])('is a real kill: %s', (_label, reason) => {
    expect(causes(killed(reason))).toEqual([])
  })
})

describe('inspectReport, the other outcomes', () => {
  it('finds the infrastructure anywhere in a runtime error, which names the file before the message', () => {
    const reason =
      'An error occurred outside of a test run: test/integration/refresh.test.mts: connect ECONNREFUSED 127.0.0.1:5432'

    expect(causes({ status: 'RuntimeError', statusReason: reason })).toEqual([NETWORK])
  })

  it('leaves a runtime error of the code alone', () => {
    const reason = 'An error occurred outside of a test run: test/integration/refresh.test.mts: Must provide name.'

    expect(causes({ status: 'RuntimeError', statusReason: reason })).toEqual([])
  })

  it.each(['Survived', 'NoCoverage', 'Timeout', 'Ignored', 'CompileError'])('does not judge a mutant that is %s', (status) => {
    expect(inspectReport(report({ status, statusReason: 'sorry, too many clients already' }))).toMatchObject({
      total: 1,
      detected: 0,
      failures: []
    })
  })

  it('counts the mutants of every file, and says where each failure is', () => {
    const files = {
      ...report(killed('sorry, too many clients already'), { status: 'Timeout' }, { status: 'Killed' }).files,
      'src/env.mts': report(killed('expected 1 to be 2')).files['src/app.mts']
    }

    expect(inspectReport({ files })).toEqual({
      total: 4,
      detected: 3,
      explained: 2,
      timedOut: 1,
      failures: [{ location: 'src/app.mts:1:7', mutatorName: 'StringLiteral', status: 'Killed', kind: CONNECTIONS }]
    })
  })
})

describe('main', () => {
  const outputFor = () => ({ log: vi.fn<(text: string) => void>(), error: vi.fn<(text: string) => void>() })
  const reading = (content: unknown) => vi.fn<(path: string, encoding: 'utf8') => string>(() => JSON.stringify(content))

  it("reads Stryker's own report unless told otherwise, and passes a clean one", () => {
    const output = outputFor()
    const read = reading(report(killed('expected 1 to be 2'), { status: 'Timeout' }))

    expect(main([], output, read)).toBe(0)

    expect(read).toHaveBeenCalledExactlyOnceWith(REPORT_PATH, 'utf8')
    expect(output.error).not.toHaveBeenCalled()
    expect(output.log).toHaveBeenCalledExactlyOnceWith(
      '✓ mutation-infra-check: 1 killed or errored mutant(s) of 2, none by the infrastructure (1 timed out, which carry no reason).'
    )
  })

  it('fails with the counts and the places, and never a word of a reason', () => {
    const output = outputFor()
    const quoting = 'connect ECONNREFUSED postgres://someone:<password>@db.example/qpanel_test'
    const read = reading(
      report(killed(quoting), killed('sorry, too many clients already'), killed('connect ECONNREFUSED x'), killed('expected 1'))
    )

    expect(main(['somewhere.json'], output, read)).toBe(1)

    expect(read).toHaveBeenCalledExactlyOnceWith('somewhere.json', 'utf8')
    expect(output.log).not.toHaveBeenCalled()
    const text = String(output.error.mock.calls[0]?.[0])
    expect(text.split('\n')).toEqual([
      '✗ mutation-infra-check: 3 of 4 killed or errored mutant(s) died of the infrastructure, not of a test that caught the change:',
      '    2 × connection lost or refused',
      '    1 × too many connections (53300)',
      '  src/app.mts:1:7 StringLiteral (Killed): connection lost or refused',
      '  src/app.mts:2:7 StringLiteral (Killed): too many connections (53300)',
      '  src/app.mts:3:7 StringLiteral (Killed): connection lost or refused',
      '  The score cannot be trusted. Free the datastores (other suites on `qpanel_test`, the connection limit of the app role),',
      '  then run the gate again. See README, "Mutation gate".'
    ])
    expect(text).not.toContain('db.example')
  })

  it.each([
    ['a report with no mutant', { files: {} }, 'lists no mutant'],
    ['kills with no reason at all', report({ status: 'Killed' }), 'gives no reason for any killed mutant'],
    ['something that is not a report', { schemaVersion: '1' }, 'is missing or is not a mutation testing report'],
    ['an empty document', null, 'is missing or is not a mutation testing report']
  ])('refuses %s', (_label, content, message) => {
    const output = outputFor()

    expect(main(['r.json'], output, reading(content))).toBe(1)

    expect(output.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`✗ mutation-infra-check: r.json ${message}`))
    expect(output.log).not.toHaveBeenCalled()
  })

  it('passes a report whose mutants were none of them killed', () => {
    expect(main([], outputFor(), reading(report({ status: 'Survived' })))).toBe(0)
  })
})

describe('the gate', () => {
  let folder = ''

  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), 'qpanel-infra-'))
  })

  afterAll(() => {
    rmSync(folder, { recursive: true, force: true })
  })

  const run = (name: string, content?: unknown) => {
    const path = join(folder, name)
    if (content !== undefined) writeFileSync(path, JSON.stringify(content))

    return spawnSync(process.execPath, [ENTRY, path], { encoding: 'utf8' })
  }

  it('exits 0 on a clean report and 1 on one the infrastructure spoiled, or on none at all', () => {
    expect(run('clean.json', report(killed('expected 1 to be 2')))).toMatchObject({ status: 0, stderr: '' })
    expect(run('spoiled.json', report(killed('sorry, too many clients already')))).toMatchObject({ status: 1, stdout: '' })
    expect(run('absent.json')).toMatchObject({ status: 1, stdout: '' })
  })

  it('runs after Stryker on the report Stryker writes, which is removed first so an old one cannot answer', () => {
    const { scripts } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      scripts: Record<string, string>
    }

    expect(scripts['test:mutation']).toBe(`rm -f ${REPORT_PATH} && stryker run && node scripts/mutation-infra-check.mjs`)
    expect(stryker.reporters).toContain('json')
    expect(stryker.jsonReporter).toEqual({ fileName: REPORT_PATH })
  })
})

describe('the number of Stryker workers', () => {
  /** The config as it reads this environment and this many cores: it is evaluated when it is imported. */
  async function workers(cores: number, env: Record<string, string>): Promise<number> {
    vi.resetModules()
    vi.doMock('node:os', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:os')>()),
      availableParallelism: () => cores
    }))

    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)

    const { default: config } = (await import('../../stryker.config.mjs')) as { default: { concurrency: number } }

    return config.concurrency
  }

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.doUnmock('node:os')
    vi.resetModules()
  })

  it('is what the app role of a workstation admits, and leaves four cores alone', async () => {
    await expect(workers(32, { CI: '', MUTATION_ROLE_CONNECTION_LIMIT: '' })).resolves.toBe(4)
    await expect(workers(6, { CI: '', MUTATION_ROLE_CONNECTION_LIMIT: '' })).resolves.toBe(2)
  })

  it('is what the app role admits on CI when the job did not raise its limit', async () => {
    await expect(workers(32, { CI: 'true', MUTATION_ROLE_CONNECTION_LIMIT: '' })).resolves.toBe(5)
  })

  it('is one a core on CI once the job raised the limit to 6 connections a worker and 8 spare', async () => {
    await expect(workers(32, { CI: 'true', MUTATION_ROLE_CONNECTION_LIMIT: String(32 * 6 + 8) })).resolves.toBe(32)
    await expect(workers(8, { CI: 'true', MUTATION_ROLE_CONNECTION_LIMIT: String(32 * 6 + 8) })).resolves.toBe(8)
  })

  it('never goes beyond what the raised limit admits, and reads nothing but a positive number', async () => {
    await expect(workers(32, { CI: 'true', MUTATION_ROLE_CONNECTION_LIMIT: String(16 * 6 + 8) })).resolves.toBe(16)
    await expect(workers(32, { CI: 'true', MUTATION_ROLE_CONNECTION_LIMIT: 'many' })).resolves.toBe(5)
    await expect(workers(32, { CI: 'true', MUTATION_ROLE_CONNECTION_LIMIT: '-5' })).resolves.toBe(5)
  })
})

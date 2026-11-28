// The infrastructure check of the mutation gate. Stryker counts a mutant as killed when a covering test fails, whatever the
// reason: a PostgreSQL that refuses a connection or cancels a statement therefore "kills" a mutant no test looked at, and the
// score reads 100 over a hole. This reads Stryker's JSON report and fails when what a killed or errored mutant died of is the
// infrastructure.
//
// ⚠️ It reads the reason of the FIRST failed test only, because that is all Stryker keeps. A datastore failure that happens
// inside the server reaches a test as a plain 500 and is invisible here, and a mutant that times out carries no reason at all.
// The limit on Stryker's workers (stryker.config.mjs) is what keeps such failures from happening; this is what notices when
// they do.

import { readFileSync } from 'node:fs'

export const REPORT_PATH = 'reports/mutation/mutation.json'

// What an infrastructure failure says. PostgreSQL answers in the language of its server (`lc_messages`): CI's speaks English and
// the owner's Italian, so a server message is listed in both, as PostgreSQL's own catalogue spells it.
const INFRASTRUCTURE = [
  {
    kind: 'too many connections (53300)',
    says: /too many connections for (?:role|database)|troppe connessioni (?:per il ruolo|al database)|sorry, too many clients|spiacente, troppi client/
  },
  { kind: 'no connection slot left (53300)', says: /remaining connection slots|i rimanenti slot di connessione/ },
  {
    kind: 'statement or lock timeout (57014, 55P03)',
    says: /canceling statement due to (?:statement|lock) timeout|annullamento dell'istruzione a causa di timeout/
  },
  {
    kind: 'server stopping or starting (57P01 to 57P03)',
    says: /terminating connection (?:due to|because)|the database system is (?:starting up|shutting down|not yet accepting)|interruzione della connessione|la connessione (?:è stata|verrà) terminata|terminazione della connessione|terminazione a causa di un segnale|il database si sta (?:avviando|spegnendo)|il sistema di database non accetta/
  },
  {
    kind: 'connection lost or refused',
    says: /connection terminated|timeout exceeded when trying to connect|(?:connect|read|write) (?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE)|getaddrinfo EAI_AGAIN|socket closed unexpectedly|CLUSTERDOWN|connection timeout/
  },
  { kind: 'an infrastructure SQLSTATE', says: /.*?SQLSTATE\W{0,3}(?:53300|55P03|57014|57P0[123])/ }
].map(({ kind, says }) => ({ kind, says: new RegExp(says.source, 'i') }))

// Where an assertion puts an error it did not expect: `… but got '<message>'`, `promise rejected "error: <message>…"`,
// `expected error: <message> … to match object`.
const UNEXPECTED_ERROR = /(?:but got |promise rejected )["']|^expected (?=\[?\w*error: )\[?/gi

/**
 * The places of a failed test's reason where the message of the error it died of begins: the start, or where an assertion quotes an
 * error it did not expect. ⚠️ Anything further in is an assertion quoting its own expectation (a test of an error report that
 * expects "terminating connection due to …"), and a test that fails on that is a real kill.
 */
function messageStarts(reason) {
  const quoted = [...reason.matchAll(UNEXPECTED_ERROR)].map((match) => reason.slice(match.index + match[0].length))

  return [reason, ...quoted].map((start) => start.replace(/^\w*error: /i, ''))
}

// A runtime error is not an assertion: Stryker puts the file it happened in before the message, so the message may be anywhere.
const DIED_OF = {
  Killed: (says, reason) => messageStarts(reason).some((start) => says.exec(start)?.index === 0),
  RuntimeError: (says, reason) => says.test(reason)
}

/** Reads a mutation testing report: the killed and errored mutants, and those among them the infrastructure took. */
export function inspectReport(report) {
  const mutants = Object.entries(report.files).flatMap(([file, entry]) => entry.mutants.map((mutant) => ({ file, ...mutant })))
  const detected = mutants.filter((mutant) => Object.hasOwn(DIED_OF, mutant.status))
  const failures = detected.flatMap(({ file, mutatorName, status, statusReason = '', location: { start } }) => {
    const cause = INFRASTRUCTURE.find(({ says }) => DIED_OF[status](says, statusReason))

    return cause === undefined
      ? []
      : [{ location: `${file}:${start.line}:${start.column}`, mutatorName, status, kind: cause.kind }]
  })

  return {
    total: mutants.length,
    detected: detected.length,
    explained: detected.filter((mutant) => Boolean(mutant.statusReason)).length,
    timedOut: mutants.filter((mutant) => mutant.status === 'Timeout').length,
    failures
  }
}

const NAME = 'mutation-infra-check'

/**
 * Checks the report at `args[0]`, by default Stryker's, and answers the exit code. ⚠️ It prints counts and places only, never a
 * reason: an error of a datastore client may quote what it was given.
 *
 * @param {string[]} args
 * @param {{ log(text: string): void, error(text: string): void }} [output]
 * @param {(path: string, encoding: 'utf8') => string} [read]
 * @returns {number}
 */
export function main(args, output = console, read = readFileSync) {
  const path = args[0] ?? REPORT_PATH
  const refuse = (...lines) => {
    output.error(`✗ ${NAME}: ${lines.join('\n  ')}`)
    return 1
  }

  let result
  try {
    result = inspectReport(JSON.parse(read(path, 'utf8')))
  } catch {
    return refuse(`${path} is missing or is not a mutation testing report. \`yarn test:mutation\` writes it.`)
  }

  const { total, detected, explained, timedOut, failures } = result
  if (total === 0) return refuse(`${path} lists no mutant: there is nothing it could vouch for.`)
  if (detected > 0 && explained === 0) return refuse(`${path} gives no reason for any killed mutant: the check would be blind.`)

  if (failures.length > 0) {
    const counts = Map.groupBy(failures, (failure) => failure.kind)

    return refuse(
      `${failures.length} of ${detected} killed or errored mutant(s) died of the infrastructure, not of a test that caught the change:`,
      ...[...counts].map(([kind, found]) => `  ${found.length} × ${kind}`),
      ...failures.map(({ location, mutatorName, status, kind }) => `${location} ${mutatorName} (${status}): ${kind}`),
      'The score cannot be trusted. Free the datastores (other suites on `qpanel_test`, the connection limit of the app role),',
      'then run the gate again. See README, "Mutation gate".'
    )
  }

  output.log(
    `✓ ${NAME}: ${detected} killed or errored mutant(s) of ${total}, none by the infrastructure (${timedOut} timed out, which carry no reason).`
  )
  return 0
}

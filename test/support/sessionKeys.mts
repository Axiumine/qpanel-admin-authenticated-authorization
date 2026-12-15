import type { SessionStore } from '@axiumine/qpanel-common/session/sessionData'
import {
  createSessionSigner,
  createSessionVerifier,
  type SessionSigner,
  type SessionVerifier,
  sessionVerifyKeyOf
} from '@axiumine/qpanel-common/session/sessionSignature'

/**
 * The keys of the tests, a local copy of qpanel-common's `test/support/sessionKeys.mts` (S-01, ADR-053). A test made-up value: base64 of 32
 * bytes, the shape `SESSION_SIGNING_KEY` has, and no real key.
 */
export const TEST_SIGNING_KEY = Buffer.alloc(32, 7).toString('base64')

/** What this service holds: it signs the sessions it rotates, and opens what it signed. */
export const TEST_SIGNER: SessionSigner = createSessionSigner(TEST_SIGNING_KEY)

/** What a service that only reads a session is given as `SESSION_VERIFY_KEY`: the public key, plain text. */
export const TEST_VERIFY_KEY = sessionVerifyKeyOf(TEST_SIGNING_KEY)
export const TEST_VERIFIER: SessionVerifier = createSessionVerifier(TEST_VERIFY_KEY)

/** A second signer, for the tests that prove a hash signed with another key is no session. */
export const OTHER_SIGNING_KEY = Buffer.alloc(32, 9).toString('base64')
export const OTHER_SIGNER: SessionSigner = createSessionSigner(OTHER_SIGNING_KEY)

/**
 * Writes a session hash as a service writes it: with its signature, bound to its key. `signer` is the tests' key unless a test proves what
 * another key does. A hash written with a plain `hSet` has no signature, which is what a forgery looks like.
 */
export async function seedSealed(
  store: Pick<SessionStore, 'hSet'>,
  key: string,
  fields: Record<string, string>,
  signer: SessionSigner = TEST_SIGNER
): Promise<void> {
  await store.hSet(key, signer.seal(key, fields))
}

/**
 * A stored session hash as a service reads it: opened, so without its signature. `undefined` when there is no such key, and `{}` when the
 * hash is there and its signature is not the one `verifier` accepts.
 */
export async function unsealed(
  store: Pick<SessionStore, 'hGetAll'>,
  key: string,
  verifier: SessionVerifier = TEST_VERIFIER
): Promise<Record<string, string> | undefined> {
  const stored = { ...(await store.hGetAll(key)) }

  return Object.keys(stored).length === 0 ? undefined : verifier.open(key, stored)
}

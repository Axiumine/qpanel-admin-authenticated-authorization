import { isIP } from 'node:net'

import type { Database } from '@thedoctorweb_agency/qpanel-common/db/schema'
import type { Kysely } from 'kysely'

/** The `audit_event.action` of a consumed refresh token presented again after the grace window (docs/data-model.md). */
export const REFRESH_REUSE_ACTION = 'refresh_reuse_detected'

/** The longest user agent that is stored: a header can be far longer, and the row is for a person to read. */
export const MAX_USER_AGENT_LENGTH = 512

/** Who made the request that triggered the event. Neither value is a credential; both may be absent. */
export interface RequestOrigin {
  /** Koa's `ctx.ip`: the empty string when there is no socket. */
  ip: string
  userAgent: string | undefined
}

/**
 * Writes the audit row of a detected reuse, as the app role (`INSERT` only: the table is append-only for it).
 *
 * ⚠️ **Nothing that reveals a token goes in the row.** `entity_id` is the lineage's `familyId`, a random UUID that names a
 * set of sessions and grants nothing, and `detail` holds the account id. No token, no digest, no key: an audit log is read by
 * a person and copied into tickets.
 *
 * The address is stored only when it parses as one (an empty or garbled `ctx.ip` would make PostgreSQL refuse the `inet`
 * column and the event would be lost), and the user agent is cut to `MAX_USER_AGENT_LENGTH`.
 */
export async function recordRefreshReuse(
  db: Pick<Kysely<Database>, 'insertInto'>,
  event: { familyId: string; adminId: string | undefined },
  origin: RequestOrigin
): Promise<void> {
  await db
    .insertInto('auditEvent')
    .values({
      action: REFRESH_REUSE_ACTION,
      entityType: 'session_family',
      entityId: event.familyId,
      ip: isIP(origin.ip) === 0 ? null : origin.ip,
      userAgent: origin.userAgent?.slice(0, MAX_USER_AGENT_LENGTH) ?? null,
      // JSON.stringify leaves out a key whose value is undefined, so an event without an admin id stores `{}`.
      detail: JSON.stringify({ adminId: event.adminId })
    })
    .execute()
}

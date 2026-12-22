import { writeAuditEvent } from '@axiumine/qpanel-common/audit/writeAuditEvent'
import type { Database } from '@axiumine/qpanel-common/db/schema'
import { describeClient } from '@axiumine/qpanel-common/http/client'
import type { Kysely } from 'kysely'

/** The `audit_event.action` of a consumed refresh token presented again after the grace window (docs/data-model.md). */
export const REFRESH_REUSE_ACTION = 'refresh_reuse_detected'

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
 * The address and the user agent are stored as `describeClient` of qpanel-common gives them: an address that does not parse is
 * `NULL` (the `inet` column would refuse it and the event would be lost), and the user agent is cut to its limit.
 */
export async function recordRefreshReuse(
  db: Kysely<Database>,
  event: { familyId: string; adminId: string | undefined },
  origin: RequestOrigin
): Promise<void> {
  await writeAuditEvent(db, {
    action: REFRESH_REUSE_ACTION,
    entityType: 'session_family',
    entityId: event.familyId,
    client: describeClient(origin.ip, origin.userAgent ?? ''),
    // JSON.stringify, in writeAuditEvent, leaves out an undefined value: an event without an admin id stores `{}`.
    detail: { adminId: event.adminId } as Record<string, string>
  })
}

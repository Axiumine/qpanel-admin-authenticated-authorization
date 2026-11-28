import type { Database } from '@thedoctorweb_agency/qpanel-common/db/schema'
import { RefreshRefusedError } from '@thedoctorweb_agency/qpanel-common/session/errors'
import type { SessionClaims } from '@thedoctorweb_agency/qpanel-common/session/sessionData'
import type { Kysely } from 'kysely'

/** What `resolveRefreshSession` asks for: the claims the next access hash will carry, read from the account, not from a token. */
export type ReadClaims = (adminId: string) => Promise<SessionClaims>

/**
 * Re-reads the admin behind a refresh session, so that a stale email cannot survive a refresh and a session whose account is
 * gone cannot be renewed: the one place this service reads the `admin` table, and it never writes it. The claims are what
 * login put in the access hash: the email.
 *
 * ⚠️ An id that is not a short run of digits, or no row, is `RefreshRefusedError`: the same answer an expired token gets, so the
 * caller learns nothing about which check failed. `admin.id` is a `smallint` with `CHECK (id = 1)`, so the singleton is `1`.
 */
// TODO(common): store the claims in the refresh hash at login, so that `resolveRefreshSession` needs no `readClaims` and this service no
// PostgreSQL read (it would keep the database for the audit write alone). A later qpanel-common.
export function createReadClaims(db: Pick<Kysely<Database>, 'selectFrom'>): ReadClaims {
  return async (adminId) => {
    // Up to four digits: `admin.id` is a `smallint` and the singleton is `1`, so a longer string is no id this system ever wrote,
    // and one past the column's range would make PostgreSQL raise instead of answering "no row". `Number('')` is 0 and
    // `Number(' 1')` is 1, which is why the shape is checked on the text and not on the number.
    if (!/^\d{1,4}$/.test(adminId)) throw new RefreshRefusedError('malformed')

    const admin = await db.selectFrom('admin').select('email').where('id', '=', Number(adminId)).executeTakeFirst()

    if (admin === undefined) throw new RefreshRefusedError('missing')

    return { email: admin.email }
  }
}

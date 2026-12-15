// The secrets this service takes from the owner's Infisical (parent ADR-040). The client is qpanel-common's.
import { describeInfisicalLoad, type InfisicalFetch, loadInfisicalSecrets } from '@axiumine/qpanel-common/config/infisical'

import { REQUIRED_ENV_VARS, SERVICE_NAME } from './config.mts'

/**
 * What this service reads, and so what Infisical may give it: nothing else a folder holds reaches the process. `NODE_ENV`
 * stays with whoever starts it.
 */
export const INFISICAL_NAMES: readonly string[] = [...REQUIRED_ENV_VARS, 'SESSION_VERIFY_KEY', 'REDIS_TLS', 'TRUST_PROXY', 'DSN']

/** The folders read unless `INFISICAL_SECRET_PATHS` names others: what the services share, then this one's own. */
export const INFISICAL_SECRET_PATHS: readonly string[] = ['/shared', `/${SERVICE_NAME}`]

/**
 * Fills `env` from Infisical when the `INFISICAL_*` settings are there, and prints which names it set; without them it does
 * nothing. Rejects with qpanel-common's `InfisicalError`, whose message quotes no value.
 */
export async function loadFromInfisical(
  env: NodeJS.ProcessEnv,
  fetch: InfisicalFetch,
  print: (line: string) => void
): Promise<void> {
  const load = await loadInfisicalSecrets(env, { names: INFISICAL_NAMES, secretPaths: INFISICAL_SECRET_PATHS, fetch })

  if (load !== undefined) print(describeInfisicalLoad(load))
}

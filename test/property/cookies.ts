// `Cookie` headers a stranger might send: the two names of the pair in every order and number, look-alike names, and values
// that are right, signed by another key, or noise. `TOKEN` is the one token ever signed with the service's key.
import { KEYGRIP_ALGORITHM } from '@thedoctorweb_agency/qpanel-common/session/keygrip'
import fc from 'fast-check'
import Keygrip from 'keygrip'

export const TOKEN = '27119032-9043-4a9f-bd4c-9d06fd576290'
export const OTHER_TOKEN = '0b4f7b2e-8f55-4c1e-9d3a-6a1d2c7e9b10'

export const keygrip = new Keygrip(['property-test-only-signing-material'], KEYGRIP_ALGORITHM)
const stranger = new Keygrip(['some-other-made-up-material'], KEYGRIP_ALGORITHM)

export const SIGNATURES = [keygrip.sign(`refresh_token=${TOKEN}`), keygrip.sign(`__Host-refresh_token=${TOKEN}`)]

/** What an HTTP header may carry: tab, printable ASCII and the upper half of latin-1. */
export const headerText = fc.stringMatching(/^[\t\x20-\x7e\x80-\xff]{0,40}$/)

const name = fc.constantFrom(
  'refresh_token',
  'refresh_token.sig',
  '__Host-refresh_token',
  '__Host-refresh_token.sig',
  ' refresh_token',
  'Refresh_Token',
  'constructor',
  '__proto__'
)

const value = fc.oneof(
  fc.constantFrom(TOKEN, OTHER_TOKEN, '', ...SIGNATURES, stranger.sign(`refresh_token=${OTHER_TOKEN}`)),
  headerText
)

export const cookieHeader: fc.Arbitrary<string> = (() => {
  const pair = fc.oneof(
    { weight: 6, arbitrary: fc.tuple(name, value).map(([key, text]) => `${key}=${text}`) },
    { weight: 1, arbitrary: headerText }
  )
  const genuine = fc.constantFrom(
    [`refresh_token=${TOKEN}`, `refresh_token.sig=${String(SIGNATURES[0])}`],
    [`__Host-refresh_token=${TOKEN}`, `__Host-refresh_token.sig=${String(SIGNATURES[1])}`]
  )
  const separator = fc.constantFrom(';', '; ', ' ;\t')

  return fc
    .tuple(fc.oneof(fc.constant<string[]>([]), genuine), fc.array(pair, { maxLength: 4 }), separator)
    .chain(([real, others, between]) =>
      fc.shuffledSubarray([...real, ...others], { minLength: real.length + others.length }).map((pairs) => pairs.join(between))
    )
})()

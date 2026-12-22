import { setLoginCookies } from '@axiumine/koa-utils/lib/setLoginCookies'

export type CookieContext = Parameters<typeof setLoginCookies>[0]

/**
 * koa-utils' `setLoginCookies` fixes the refresh cookie at 90 days and takes no option for it. This sets the same cookie, under
 * the same names and attributes, but lets the browser keep it only as long as the session it names: 1 day, or 30 with
 * `rememberMe`, counted from the login.
 *
 * ⚠️ The empty value is koa-utils expiring the old cookie pair of `REFRESH_COOKIE_HOST_PREFIX`: a `maxAge` there would give it a
 * new life.
 */
export function setRefreshCookie({ cookies, request }: CookieContext, refreshToken: string, maxAgeMs: number): void {
  const sameCookiesWithThatAge = {
    request,
    cookies: {
      get: cookies.get.bind(cookies),
      set: (name, value, options) => cookies.set(name, value, value === '' ? options : { ...options, maxAge: maxAgeMs })
    } satisfies CookieContext['cookies']
  }

  // `request` is optional in koa-utils' type and may not be given as `undefined` there: it is only read, to find the old pair.
  setLoginCookies(sameCookiesWithThatAge as CookieContext, refreshToken)
}

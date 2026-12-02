import { totp } from './totp'

/** The `name=value` pairs of a response's Set-Cookie headers as a Cookie header; cookies the response expires are dropped. */
function cookiesOf(response: Response): string {
  return response.headers.getSetCookie()
    .filter(line => !/max-age=0\b/i.test(line))
    .map(line => line.split(';')[0]!)
    .join('; ')
}

/**
 * Signs the owner in through a running server's own auth routes, enrols TOTP and verifies a code, and returns the
 * Cookie header of the signed-in session. Every request carries `Origin` equal to `baseUrl`, as the browser sends it
 * from Homeline's own page. The owner must already exist and `baseUrl` must be the server's configured base URL.
 */
export async function signInWithTotp(
  send: (path: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<Response>,
  baseUrl: string,
  credentials: { email: string; password: string },
): Promise<string> {
  return (await enrolWithTotp(send, baseUrl, credentials)).cookie
}

/** As signInWithTotp, and also returns the authenticator's otpauth:// URI, for a test that signs in again with a code. */
export async function enrolWithTotp(
  send: (path: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<Response>,
  baseUrl: string,
  credentials: { email: string; password: string },
): Promise<{ cookie: string; totpURI: string }> {
  const post = async (path: string, body: unknown, cookie?: string): Promise<Response> => {
    const res = await send(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'origin': baseUrl, ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    })
    if (res.status !== 200) throw new Error(`${path} answered ${res.status}`)
    return res
  }
  const signedIn = await post('/api/auth/sign-in/email', credentials)
  const first = cookiesOf(signedIn)
  const enabled = await post('/api/auth/two-factor/enable', { password: credentials.password }, first)
  const { totpURI } = await enabled.json() as { totpURI: string }
  const verified = await post('/api/auth/two-factor/verify-totp', { code: totp(totpURI) }, first)
  return { cookie: cookiesOf(verified) || first, totpURI }
}

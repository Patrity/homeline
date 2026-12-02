import { createAuthClient } from 'better-auth/vue'
import { twoFactorClient } from 'better-auth/client/plugins'

/** What `GET /api/owner/me` answers. */
export interface Me {
  email: string
  totp_enabled: boolean
}

/** An error from the owner's API or the sign-in routes, with a message fit to show as it is. */
export class OwnerError extends Error {
  constructor(message: string, public status: number, public code: string | null) {
    super(message)
    this.name = 'OwnerError'
  }
}

/**
 * The seconds a 429 says to wait: Homeline's gate sends Retry-After, the sign-in library sends X-Retry-After. Null when
 * neither holds a whole number.
 */
function retryAfterOf(response: Response): number | null {
  const value = response.headers.get('retry-after') ?? response.headers.get('x-retry-after')
  return value !== null && /^\d+$/.test(value.trim()) ? Number(value.trim()) : null
}

/** "Too many attempts. Try again later.", or, with a wait from the server, "Try again in N minutes" (rounded up) or "in N seconds". */
export function tooManyMessage(seconds: number | null): string {
  if (seconds === null) return 'Too many attempts. Try again later.'
  if (seconds < 60) {
    const n = Math.max(seconds, 1)
    return `Too many attempts. Try again in ${n} second${n === 1 ? '' : 's'}.`
  }
  const minutes = Math.ceil(seconds / 60)
  return `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`
}

/** The wait the sign-in routes gave with their last 429, for authErrorMessage (the client's error object carries no headers). */
let lastAuthRetryAfter: number | null = null

function makeAuthClient() {
  return createAuthClient({
    // The page's own origin: the server refuses sign-in requests from any other.
    baseURL: window.location.origin,
    basePath: '/api/auth',
    plugins: [twoFactorClient()],
    // The default plugin follows a `{ redirect, url }` answer by itself (the sign-in steps of an OAuth authorization
    // answer one); the pages navigate on their own, once.
    disableDefaultFetchPlugins: true,
    // The session hook is never used ("who am I" is GET /api/owner/me); this keeps it from refetching if it ever is.
    sessionOptions: { refetchOnWindowFocus: false },
    fetchOptions: {
      onError(context) {
        lastAuthRetryAfter = context.response.status === 429 ? retryAfterOf(context.response) : null
      },
    },
  })
}

let authClient: ReturnType<typeof makeAuthClient> | null = null

/** better-auth's client, for the sign-in routes the server lists: sign-in, sign-out, two-factor enable and verify, change-password. */
export function useAuthClient() {
  authClient ??= makeAuthClient()
  return authClient
}

/** True after the first 401 until the sign-in page is shown again, so a burst of refused calls navigates once. */
let leaving = false

/** Called by the sign-in page when it is shown. */
export function resetLeaving() {
  leaving = false
}

/**
 * The signed-in owner, as far as this page knows (null when not signed in or not yet asked), and whether the server
 * says the web app is off. In memory only.
 */
export function useOwnerState() {
  return {
    me: useState<Me | null>('owner-me', () => null),
    disabled: useState<boolean>('owner-web-app-disabled', () => false),
  }
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text()
  if (text === '') return null
  try {
    return JSON.parse(text)
  }
  catch {
    return null
  }
}

function errorOf(body: unknown): { code: string | null; message: string | null } {
  const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error
  return {
    code: typeof error?.code === 'string' ? error.code : null,
    message: typeof error?.message === 'string' ? error.message : null,
  }
}

/**
 * One request to the owner's API: JSON in and out, same origin. A refusal is thrown as an OwnerError with the
 * server's message. A 401 clears what the page knows and goes to sign-in, once; nothing is retried. (The server neither
 * counts nor expires a stale cookie: signing in again replaces it.) `opts.signIn` is the sign-in page to go to instead
 * of /login (the consent page sends the owner to the OAuth sign-in page, with its query). A 403 totp_required goes to the setup page; a 503 web_app_disabled
 * marks the web app as off, and the layout says so.
 */
export async function ownerCall<T>(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown, opts: { signIn?: string } = {}): Promise<T> {
  const state = useOwnerState()
  let response: Response
  try {
    response = await fetch(`/api/owner${path}`, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? { accept: 'application/json' } : { 'accept': 'application/json', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }
  catch {
    throw new OwnerError('Homeline could not be reached. Check that it is running and try again.', 0, null)
  }
  const data = await readJson(response)
  if (response.ok) return data as T
  const { code, message } = errorOf(data)
  if (response.status === 401) {
    state.me.value = null
    if (!leaving) {
      leaving = true
      await navigateTo(opts.signIn ?? '/login')
    }
    throw new OwnerError('Sign in again.', 401, code)
  }
  if (response.status === 403 && code === 'totp_required') {
    await navigateTo('/setup')
    throw new OwnerError('Set up two-factor sign-in first.', 403, code)
  }
  if (response.status === 429) throw new OwnerError(tooManyMessage(retryAfterOf(response)), 429, code)
  if (response.status === 503 && code === 'web_app_disabled') {
    state.disabled.value = true
    throw new OwnerError('The web app is not configured on this server.', 503, code)
  }
  throw new OwnerError(message ?? `The request failed (${response.status}).`, response.status, code)
}

/**
 * Who is signed in: the owner, null when nobody is (or the session is gone), or 'disabled' when the web app is off.
 * Does not navigate; the route middleware decides where to go.
 */
export async function fetchMe(): Promise<Me | null | 'disabled'> {
  const state = useOwnerState()
  const response = await fetch('/api/owner/me', { credentials: 'same-origin', headers: { accept: 'application/json' } })
  const data = await readJson(response)
  if (response.ok) {
    state.me.value = data as Me
    state.disabled.value = false
    return state.me.value
  }
  if (response.status === 503 && errorOf(data).code === 'web_app_disabled') {
    state.disabled.value = true
    return 'disabled'
  }
  state.me.value = null
  if (response.status === 401) return null
  if (response.status === 429) throw new OwnerError(tooManyMessage(retryAfterOf(response)), 429, errorOf(data).code)
  throw new OwnerError(errorOf(data).message ?? `Homeline answered ${response.status}.`, response.status, errorOf(data).code)
}

/** A better-auth client error, put in plain words. */
export function authErrorMessage(error: { status?: number; code?: string; message?: string } | null | undefined, fallback: string): string {
  if (!error) return fallback
  if (error.status === 429) return tooManyMessage(lastAuthRetryAfter)
  if (error.status === 503) {
    useOwnerState().disabled.value = true
    return 'The web app is not configured on this server.'
  }
  switch (error.code) {
    case 'INVALID_EMAIL_OR_PASSWORD': return 'The email or password is wrong.'
    case 'INVALID_PASSWORD': return 'The password is wrong.'
    case 'INVALID_CODE': return 'That code is wrong or has expired. Enter the code your authenticator shows now.'
    case 'INVALID_BACKUP_CODE': return 'That backup code is wrong or has already been used.'
    case 'INVALID_TWO_FACTOR_COOKIE': return 'The sign-in took too long. Start again with your email and password.'
    case 'PASSWORD_TOO_SHORT': return 'The new password is too short: use at least 12 characters.'
    case 'PASSWORD_TOO_LONG': return 'The new password is too long.'
  }
  if (error.status === 0 || error.status === undefined) return 'Homeline could not be reached. Check that it is running and try again.'
  return error.message || fallback
}

/**
 * Signs out, forgets the owner, and goes to the sign-in page. When the server did not confirm the sign-out, nothing
 * changes on the page and an OwnerError says so: the session may still be valid, so the page must not look signed out.
 */
export async function signOut(): Promise<void> {
  let result: Awaited<ReturnType<ReturnType<typeof useAuthClient>['signOut']>>
  try {
    result = await useAuthClient().signOut()
  }
  catch {
    throw new OwnerError('Homeline could not be reached, so you are still signed in. Try again.', 0, null)
  }
  if (result.error) {
    const message = authErrorMessage(result.error, 'Signing out failed.')
    throw new OwnerError(`${message} You are still signed in.`, result.error.status ?? 0, result.error.code ?? null)
  }
  useOwnerState().me.value = null
  await navigateTo('/login')
}

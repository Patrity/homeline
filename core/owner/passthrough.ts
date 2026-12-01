import { recordAudit } from '../audit/audit'
import { BackendUnavailable } from '../backend/types'
import type { Core } from '../index'

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE'
const METHODS: readonly string[] = ['GET', 'POST', 'PUT', 'DELETE']
const PREFIX = '/api/v1/'
const MAX_PATH = 1000
/** Whitespace and control characters of every kind, Unicode ones included. */
const BLANK_OR_CONTROL = /[\s\p{Cc}]/u
/** A percent sign that does not start an escape, or an escape that stands for a dot, a slash or a backslash. */
const PERCENT_THAT_CHANGES_THE_PATH = /%(?![0-9a-f]{2})|%(?:2e|2f|5c)/i

export type PassthroughResult =
  | { ok: true; status: number; body: unknown }
  | { ok: false; status: 400 | 503; code: 'invalid' | 'backend_unavailable'; message: string }

/** Why a path may not be sent, or null. The path leaves this function only if it stays under /api/v1/ on the configured host. */
function pathProblem(path: unknown): string | null {
  if (typeof path !== 'string') return 'path must be text'
  if (!path.startsWith(PREFIX) || path.length === PREFIX.length) return `path must start with ${PREFIX} and name a route`
  if (path.length > MAX_PATH) return `path must be at most ${MAX_PATH} characters`
  if (path.includes('..') || path.includes('//') || /[\\?#@]/.test(path) || BLANK_OR_CONTROL.test(path)) {
    return 'path must not contain "..", "//", a backslash, "?", "#", "@", whitespace or a control character'
  }
  if (PERCENT_THAT_CHANGES_THE_PATH.test(path)) return 'path must not contain an escape for ".", "/" or "\\", or a "%" that starts no escape'
  return null
}

/** The query as strings, or a reason it is refused. A `password` key, in any letter case, is refused: Homeline adds the backend's own. */
function queryProblem(query: unknown): { ok: true; query: Record<string, string> | undefined } | { ok: false; message: string } {
  if (query === undefined) return { ok: true, query: undefined }
  if (typeof query !== 'object' || query === null || Array.isArray(query)) return { ok: false, message: 'query must be an object' }
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(query)) {
    if (typeof value !== 'string') return { ok: false, message: 'every query value must be text' }
    if (name.toLowerCase() === 'password') return { ok: false, message: 'query must not name a password' }
    out[name] = value
  }
  return { ok: true, query: out }
}

/**
 * The owner's pass-through to the backend's own API. Every call is audited with the method, the path and the answer's
 * status, never the query values, the body or the answer. A call that is refused records no path: it could hold anything.
 */
export async function passthrough(
  core: Core,
  owner: { userId: string; email: string },
  input: { method: string; path: string; query?: unknown; body?: unknown },
  ctx: { clientAddress?: string | null },
): Promise<PassthroughResult> {
  const actor = { kind: 'owner' as const, id: owner.userId, name: owner.email }
  const clientAddress = ctx.clientAddress ?? null
  const refuse = (message: string): PassthroughResult => {
    recordAudit(core, {
      actor, action: 'passthrough', result: 'refused', reason: 'invalid', clientAddress,
      detail: METHODS.includes(input.method) ? { method: input.method } : {},
    })
    return { ok: false, status: 400, code: 'invalid', message }
  }

  if (!METHODS.includes(input.method)) return refuse('method must be GET, POST, PUT or DELETE')
  const method = input.method as Method
  const problem = pathProblem(input.path)
  if (problem !== null) return refuse(problem)
  const query = queryProblem(input.query)
  if (!query.ok) return refuse(query.message)
  if (method === 'GET' && input.body !== undefined) return refuse('a GET request has no body')

  const detail = { method, path: input.path }
  try {
    const answer = await core.backend.raw({
      method,
      path: input.path,
      ...(query.query !== undefined ? { query: query.query } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
    })
    recordAudit(core, { actor, action: 'passthrough', result: 'ok', clientAddress, detail: { ...detail, status: answer.status } })
    return { ok: true, status: answer.status, body: answer.body }
  } catch (error) {
    if (!(error instanceof BackendUnavailable)) throw error
    recordAudit(core, { actor, action: 'passthrough', result: 'error', reason: 'backend_unavailable', clientAddress, detail })
    return { ok: false, status: 503, code: 'backend_unavailable', message: 'The backend could not be reached.' }
  }
}

import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseRecipient } from '../core/addresses'
import { MIN_BACKEND_VERSION, versionAtLeast } from '../core/backend/health'
import { chatGuidFor } from '../core/backend/bluebubbles/client'
import { pickFixtureFields, type FixtureKind } from './pick-fixture-fields'
import { FIXTURE_TEXT, scrubFixtureWithReport } from './scrub-fixture'

export interface RecordDeps {
  env: Record<string, string | undefined>
  fetchImpl: typeof fetch
  /** Receives a bare file name such as 'server-info.json' and its contents. */
  writeFile(name: string, contents: string): void | Promise<void>
  /** Progress lines. Never receives a response value, the password, the recipient or the server address. */
  out(line: string): void
}

const TIMEOUT_MS = 15_000

class Refused extends Error {}

/** Describes a failed request by its code only: a raw error message can quote the URL, which carries the password. */
function describeFailure(e: unknown): string {
  const name = (e as { name?: unknown } | null)?.name
  if (name === 'TimeoutError' || name === 'AbortError') return 'timeout'
  const code = (e as { cause?: { code?: unknown } } | null)?.cause?.code
  return typeof code === 'string' ? code : 'unknown error'
}

/** Records the four fixture files. Returns the process exit code. Writes nothing unless all four requests worked. */
export async function recordFixtures(deps: RecordDeps): Promise<number> {
  const { env, out } = deps
  const password = env.BLUEBUBBLES_PASSWORD
  const recipientText = env.HOMELINE_TEST_RECIPIENT
  if (!password || !recipientText) {
    out('Refusing to run: set HOMELINE_TEST_RECIPIENT and BLUEBUBBLES_PASSWORD. Nothing was sent.')
    return 1
  }
  const parsed = parseRecipient(recipientText)
  if (!parsed.ok) {
    out('Refusing to run: HOMELINE_TEST_RECIPIENT is not a usable recipient (an E.164 number, an email address or chat:<id>). Nothing was sent.')
    return 1
  }
  const recipient = parsed.recipient
  const base = (env.BLUEBUBBLES_URL || 'http://127.0.0.1:1234').replace(/\/+$/, '')

  /** One request. Returns the HTTP status and the parsed body; throws Refused with a message that holds no value from the server. */
  async function call(label: string, method: 'GET' | 'POST', path: string, query: Record<string, string>, body?: unknown) {
    const params = new URLSearchParams({ ...query, password: password! })
    let res: Response
    try {
      res = await deps.fetchImpl(`${base}/api/v1${path}?${params}`, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch (e) {
      throw new Refused(`${label}: the server could not be reached (${describeFailure(e)}).`)
    }
    let json: unknown
    try {
      json = JSON.parse(await res.text())
    } catch {
      throw new Refused(`${label}: the server answered HTTP ${res.status} with something that is not JSON.`)
    }
    if (typeof json !== 'object' || json === null || Array.isArray(json)) {
      throw new Refused(`${label}: the server answered HTTP ${res.status} with an unexpected body.`)
    }
    return { status: res.status, json: json as Record<string, unknown> }
  }

  const files: Array<[string, FixtureKind, unknown]> = []
  try {
    const info = await call('server info', 'GET', '/server/info', {})
    const d = info.json.data as Record<string, unknown> | undefined
    if (info.status !== 200 || !d || typeof d.server_version !== 'string') {
      throw new Refused(`server info: the server answered HTTP ${info.status}, not server info.`)
    }
    if (!versionAtLeast(d.server_version, MIN_BACKEND_VERSION)) {
      throw new Refused(`The server is older than ${MIN_BACKEND_VERSION}. Nothing was sent.`)
    }
    if (d.helper_connected !== true || d.private_api !== true) {
      throw new Refused('The Private API helper is not connected. Nothing was sent.')
    }
    files.push(['server-info.json', 'server-info', info.json])

    const chatGuid = chatGuidFor(recipient)
    const sent = await call('send', 'POST', '/message/text', {}, { chatGuid, tempGuid: randomUUID(), message: FIXTURE_TEXT, method: 'private-api' })
    if (sent.status < 200 || sent.status >= 300) throw new Refused(`send: the server answered HTTP ${sent.status}.`)
    files.push(['send-text-ok.json', 'send-ok', sent.json])

    const messages = await call('read chat', 'GET', `/chat/${encodeURIComponent(chatGuid)}/message`, { limit: '5', sort: 'DESC' })
    if (messages.status !== 200 || !Array.isArray(messages.json.data)) throw new Refused(`read chat: the server answered HTTP ${messages.status}, not a message list.`)
    files.push(['chat-messages.json', 'chat-messages', messages.json])

    const invalid = await call('invalid send', 'POST', '/message/text', {}, { chatGuid: '', tempGuid: randomUUID(), message: FIXTURE_TEXT, method: 'private-api' })
    if (invalid.status < 400 || invalid.status >= 500) throw new Refused(`invalid send: expected a 4xx answer, got HTTP ${invalid.status}.`)
    files.push(['send-text-400.json', 'send-400', invalid.json])
  } catch (e) {
    if (e instanceof Refused) {
      out(`${e.message} No fixture was written.`)
      return 1
    }
    throw e
  }

  // Only allowlisted fields are kept, then scrubbed, before anything is written. Only field names and a count reach the output.
  for (const [name, kind, raw] of files) {
    const report = scrubFixtureWithReport(pickFixtureFields(kind, raw))
    await deps.writeFile(name, `${JSON.stringify(report.value, null, 2)}\n`)
    out(`${name}: ${report.scrubbed} strings scrubbed. Fields kept: ${report.keptFields.join(', ') || '(none)'}`)
  }
  out('Read the diff of the fixtures by eye before committing them.')
  return 0
}

function isEntryPoint(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'core', 'backend', 'bluebubbles', 'fixtures', 'recorded')
  process.exitCode = await recordFixtures({
    env: process.env,
    fetchImpl: fetch,
    writeFile: (name, contents) => {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, name), contents)
    },
    out: line => console.log(line),
  })
}

<script setup lang="ts">
interface Entry {
  id: string
  at: string
  actor: { kind: string; id: string | null; name: string }
  action: string
  result: 'ok' | 'refused' | 'error'
  reason: string | null
  to: string | null
  message_id: string | null
  text: string | null
  client_address: string | null
  detail: Record<string, unknown> | null
}

const ACTIONS = [
  'message.send', 'message.replay', 'message.failed', 'message.requeued', 'message.corrected', 'message.read',
  'me.read', 'caller.create', 'caller.update', 'caller.revoke', 'events.read', 'chats.list', 'chat.read',
  'reaction.add', 'reaction.remove', 'presence.typing', 'presence.read', 'request.limited', 'retention.prune',
  'owner.sign_in', 'owner.totp', 'owner.totp_start', 'owner.totp_enrol', 'owner.password_change', 'owner.sign_out', 'owner.create',
  'owner.reset', 'owner.callers_read', 'owner.audit_read', 'owner.status_read', 'passthrough',
  'oauth.consent', 'oauth.deny', 'oauth.revoke',
]
const PAGE = 50

const callers = ref<CallerView[]>([])
const caller = ref('')
const action = ref('')
const entries = ref<Entry[]>([])
const nextBefore = ref<number | null>(null)
const shown = ref(new Set<string>())
const error = ref('')
const loading = ref(false)
const loaded = ref(false)
/** The filters that produced the rows on screen. "Older" pages with these, not with what the selects show now. */
const applied = ref({ caller: '', action: '' })

function query(filters: { caller: string; action: string }, before?: number): string {
  const q = new URLSearchParams({ limit: String(PAGE) })
  if (filters.caller) q.set('caller', filters.caller)
  if (filters.action) q.set('action', filters.action)
  if (before !== undefined) q.set('before', String(before))
  return q.toString()
}

async function load(older = false) {
  error.value = ''
  loading.value = true
  const filters = older ? applied.value : { caller: caller.value, action: action.value }
  try {
    const page = await ownerCall<{ entries: Entry[]; next_before: number | null }>('GET', `/audit?${query(filters, older ? nextBefore.value ?? undefined : undefined)}`)
    applied.value = filters
    entries.value = older ? [...entries.value, ...page.entries] : page.entries
    nextBefore.value = page.next_before
    if (!older) shown.value = new Set()
    loaded.value = true
  }
  catch (e) {
    error.value = (e as Error).message
  }
  finally {
    loading.value = false
  }
}

onMounted(async () => {
  await load()
  // The key names for the filter. Not fatal when it fails: the log is already shown.
  try {
    callers.value = (await ownerCall<{ callers: CallerView[] }>('GET', '/callers')).callers
  }
  catch {
    callers.value = []
  }
})

function toggle(id: string) {
  const next = new Set(shown.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  shown.value = next
}

function actorText(e: Entry): string {
  if (e.actor.kind === 'system') return 'system'
  return `${e.actor.kind}: ${e.actor.name}`
}

function detailText(e: Entry): string {
  if (!e.detail) return ''
  return Object.entries(e.detail).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('; ')
}
</script>

<template>
  <section>
    <h1>Audit log</h1>
    <form class="filters" @submit.prevent="load()">
      <div class="field">
        <label for="caller">Key</label>
        <select id="caller" v-model="caller">
          <option value="">Any</option>
          <option v-for="c in callers" :key="c.id" :value="c.id">{{ c.name }}</option>
        </select>
      </div>
      <div class="field">
        <label for="action">Action</label>
        <select id="action" v-model="action">
          <option value="">Any</option>
          <option v-for="a in ACTIONS" :key="a" :value="a">{{ a }}</option>
        </select>
      </div>
      <div class="actions">
        <button type="submit" :disabled="loading">Show</button>
      </div>
    </form>
    <p class="hint">The key filter shows what a key did itself. What you did to a key is under the caller.* actions.</p>

    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="loaded && entries.length === 0">Nothing matches.</p>
    <div v-if="entries.length" class="table-wrap">
      <table>
        <thead>
          <tr>
            <th scope="col">When</th>
            <th scope="col">Who</th>
            <th scope="col">Action</th>
            <th scope="col">Result</th>
            <th scope="col">To</th>
            <th scope="col">From address</th>
            <th scope="col">Detail</th>
          </tr>
        </thead>
        <tbody>
          <template v-for="e in entries" :key="e.id">
            <tr>
              <td class="nowrap">{{ when(e.at) }}</td>
              <td>{{ actorText(e) }}</td>
              <td class="nowrap">{{ e.action }}</td>
              <td :class="{ 'error-text': e.result !== 'ok' }">{{ e.result }}<span v-if="e.reason">: {{ e.reason }}</span></td>
              <td class="nowrap">{{ e.to ?? '' }}</td>
              <td>{{ e.client_address ?? '' }}</td>
              <td>
                {{ detailText(e) }}
                <button v-if="e.text !== null" type="button" class="link-button" :aria-expanded="shown.has(e.id)" @click="toggle(e.id)">
                  {{ shown.has(e.id) ? 'Hide text' : 'Show text' }}
                </button>
              </td>
            </tr>
            <tr v-if="e.text !== null && shown.has(e.id)" class="text-row">
              <td colspan="7"><div class="message-text">{{ e.text }}</div></td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
    <div v-if="nextBefore !== null" class="actions">
      <button type="button" class="secondary" :disabled="loading" @click="load(true)">Older</button>
    </div>
  </section>
</template>

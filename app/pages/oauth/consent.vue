<script setup lang="ts">
// The consent page an OAuth authorization is sent to once the owner is signed in. Its URL carries the query the
// library signed: it is read from this page's own address into component state and sent only to this server's describe
// and consent routes. It is never stored, logged or shown. Everything the client says about itself is shown as text.

/** What `POST /api/owner/oauth/describe` answers. */
interface Described {
  client: { id: string; name: string | null; host: string; redirect_host: string | null }
  requested: string[]
  /** Whether the application asked to stay connected (offline_access): it then renews its access on its own. */
  renews: boolean
  existing: null | {
    caller_id: string
    name: string
    permissions: string[]
    recipients: string[]
    limits: { rate_per_minute: number; daily_cap: number; max_length: number }
    revoked: boolean
    expires_at: string | null
    expired: boolean
  }
}

const query = ref('')
const described = ref<Described | null>(null)
const loadError = ref('')
const error = ref('')
/** A refusal after which this request cannot go on: the owner starts again from the client. */
const finished = ref(false)
const busy = ref(false)

const name = ref('')
const permissions = ref<string[]>([])
const recipients = ref('')
const ratePerMinute = ref(5)
const dailyCap = ref(30)
const maxLength = ref(1500)

const offered = computed(() => PERMISSIONS.filter(p => described.value?.requested.includes(p.name)))
/** The connection as it stands, when it is live: neither disconnected nor expired. A form for any other starts afresh. */
const live = computed(() => {
  const existing = described.value?.existing
  return existing && !existing.revoked && !existing.expired ? existing : null
})
/** Permissions the application asks for that its live connection does not hold: not ticked, and marked new. */
const added = computed(() => live.value ? (described.value?.requested ?? []).filter(p => !live.value!.permissions.includes(p)) : [])
/** Permissions the live connection holds now that the client did not ask for this time: approving drops them. */
const dropped = computed(() => (live.value?.permissions ?? []).filter(p => !described.value?.requested.includes(p)))
const readsAndSends = computed(() => permissions.value.includes('send') && permissions.value.some(isReading))
const nobody = computed(() => recipientLines(recipients.value).length === 0)

const START_AGAIN = 'Start the connection again from the application that asked for it.'

/** The name a first connection gets by default: the client's host, in the characters a name may hold (as the server makes it). */
function defaultName(host: string): string {
  return host.replace(/[^\w.-]/g, '-').slice(0, 64)
}

/**
 * The form as the page opens. A live connection is shown as it stands: what it holds now and the application asks for
 * again is ticked, anything new is not. A first connection, and one that was disconnected or has expired, starts
 * afresh: send alone (when asked for), nobody listed and the default limits; only the earlier name is kept.
 */
function fill(d: Described) {
  described.value = d
  const defaults = emptyKeyForm()
  const existing = d.existing
  const current = existing && !existing.revoked && !existing.expired ? existing : null
  name.value = existing?.name ?? defaultName(d.client.host)
  permissions.value = current
    ? current.permissions.filter(p => d.requested.includes(p))
    : d.requested.filter(p => p === 'send')
  recipients.value = current ? current.recipients.join('\n') : ''
  ratePerMinute.value = current?.limits.rate_per_minute ?? defaults.ratePerMinute
  dailyCap.value = current?.limits.daily_cap ?? defaults.dailyCap
  maxLength.value = current?.limits.max_length ?? defaults.maxLength
}

/** A refusal in plain words; for one that ends the request, the page stops offering Allow and Deny. */
function explain(e: unknown): string {
  if (!(e instanceof OwnerError)) return (e as Error).message
  switch (e.code) {
    case 'invalid_request':
      finished.value = true
      return `This request has expired or is not valid. ${START_AGAIN}`
    case 'disconnected':
      finished.value = true
      return `This connection was ended in another window while this page was open. ${START_AGAIN}`
    case 'name_taken':
      return 'Another key or connection already has this name. Choose another name.'
    case 'not_found':
      finished.value = true
      return 'Connecting applications is not turned on on this server.'
  }
  return keyErrorText(e.message)
}

onMounted(async () => {
  const search = window.location.search
  if (search.length <= 1) {
    loadError.value = `This page was opened without a request. ${START_AGAIN}`
    return
  }
  query.value = search.slice(1)
  try {
    fill(await ownerCall<Described>('POST', '/oauth/describe', { query: query.value }, { signIn: `/oauth/login${search}` }))
  }
  catch (e) {
    if ((e as OwnerError).status !== 401) loadError.value = explain(e)
  }
})

onBeforeUnmount(() => {
  query.value = ''
})

async function decide(decision: 'allow' | 'deny') {
  error.value = ''
  busy.value = true
  let redirect: string
  try {
    const grant = decision === 'deny'
      ? {}
      : {
          ...(described.value?.existing && name.value === described.value.existing.name ? {} : { name: name.value.trim() }),
          permissions: [...permissions.value],
          recipients: recipientLines(recipients.value),
          rate_per_minute: Number(ratePerMinute.value),
          daily_cap: Number(dailyCap.value),
          max_length: Number(maxLength.value),
        }
    redirect = (await ownerCall<{ redirect: string }>('POST', '/oauth/consent', { query: query.value, decision, ...grant }, { signIn: `/oauth/login?${query.value}` })).redirect
  }
  catch (e) {
    error.value = explain(e)
    busy.value = false
    return
  }
  // The buttons stay disabled: the browser goes back to the application, with a code or with the refusal.
  query.value = ''
  if (!navigateAway(redirect)) {
    error.value = REFUSED_NAVIGATION
    finished.value = true
    busy.value = false
  }
}
</script>

<template>
  <section class="narrow consent">
    <h1>Connect an application</h1>

    <p v-if="loadError" class="error" role="alert">{{ loadError }}</p>
    <p v-else-if="!described" role="status">Loading…</p>

    <template v-else>
      <p>This application is asking to use Homeline for you:</p>
      <p class="client-host">{{ described.client.host }}</p>
      <p v-if="described.client.name" class="hint claim">
        It calls itself “<span class="client-claim">{{ described.client.name }}</span>”. That is the application’s own
        description of itself; Homeline has not checked it. The address above is what identifies it.
      </p>
      <dl class="facts">
        <dt>Sends you back to</dt>
        <dd>{{ described.client.redirect_host ?? '—' }}</dd>
        <dt>Application id</dt>
        <dd class="mono">{{ described.client.id }}</dd>
      </dl>

      <template v-if="described.existing">
        <p v-if="described.existing.revoked" class="warning" role="note">
          This application was connected before, as {{ described.existing.name }}, and you disconnected it. Allowing
          connects it again with the settings below, which start afresh.
        </p>
        <p v-else-if="described.existing.expired" class="warning" role="note">
          This application is connected as {{ described.existing.name }}, but its connection expired
          {{ when(described.existing.expires_at) }}. Allowing starts it again with the settings below, which start
          afresh, with no expiry.
        </p>
        <p v-else class="warning" role="note">
          This application is already connected, as {{ described.existing.name }}. Allowing replaces its settings with
          the ones below<template v-if="described.existing.expires_at">; it still expires {{ when(described.existing.expires_at) }}</template>.
        </p>
      </template>

      <form class="stack" @submit.prevent="decide('allow')">
        <fieldset class="stack" :disabled="busy || finished">
          <legend>What it may do</legend>
          <p v-if="offered.length === 0" class="hint">
            The application asked for nothing Homeline can grant, so it cannot be allowed. Deny it.
          </p>
          <label v-for="p in offered" :key="p.name" class="check">
            <input v-model="permissions" type="checkbox" :value="p.name">
            <span>
              <strong>{{ p.name }}</strong><template v-if="added.includes(p.name)"> <span class="badge warn">new</span></template>: {{ p.text }}
            </span>
          </label>
          <p v-if="added.length" class="hint">
            Marked new: the application did not hold {{ added.length === 1 ? 'this' : 'these' }} before. Tick
            {{ added.length === 1 ? 'it' : 'them' }} only if you mean to grant {{ added.length === 1 ? 'it' : 'them' }} now.
          </p>
          <p v-if="offered.length && permissions.length === 0" class="hint">Tick at least one, or deny the request.</p>
          <p v-if="dropped.length" class="hint">
            It holds {{ dropped.join(', ') }} now, which it did not ask for this time. Allowing removes
            {{ dropped.length === 1 ? 'it' : 'them' }}.
          </p>
          <p v-if="readsAndSends" class="warning" role="alert">
            An application that reads messages can be steered by what a message says. With send as well, it could act
            on a text from anyone it reads. List only people you trust to text it.
          </p>
        </fieldset>

        <fieldset class="stack" :disabled="busy || finished">
          <legend>Who it may talk to</legend>
          <div class="field">
            <label for="recipients">People and chats, one per line</label>
            <textarea id="recipients" v-model="recipients" rows="4" spellcheck="false" autocomplete="off" />
            <p class="hint">A phone number such as +15555550100, an email address such as name@example.com, or a group as chat:&lt;id&gt;.</p>
          </div>
          <p v-if="nobody" class="hint">
            With nobody listed, this connection can reach nobody. You can allow it like that and add people later on its
            page under Keys.
          </p>
        </fieldset>

        <fieldset class="stack" :disabled="busy || finished">
          <legend>Name and limits</legend>
          <div class="field">
            <label for="name">Name</label>
            <input id="name" v-model="name" type="text" required maxlength="64" pattern="[A-Za-z0-9 ._\-]{1,64}" autocomplete="off">
            <p class="hint">How the connection is listed under Keys and in the audit log.</p>
          </div>
          <div class="grid">
            <div class="field">
              <label for="rate">Per minute</label>
              <input id="rate" v-model.number="ratePerMinute" type="number" min="1" max="600" step="1" required>
            </div>
            <div class="field">
              <label for="daily">Per day</label>
              <input id="daily" v-model.number="dailyCap" type="number" min="1" max="100000" step="1" required>
            </div>
            <div class="field">
              <label for="maxlength">Longest text (characters)</label>
              <input id="maxlength" v-model.number="maxLength" type="number" min="1" max="20000" step="1" required>
            </div>
          </div>
        </fieldset>

        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <p class="hint" role="note">
          <template v-if="described.renews">
            Once allowed, the application stays connected and renews its access on its own, until it goes unused for
            30 days or you disconnect it under Keys.
          </template>
          <template v-else>
            Once allowed, the connection ends after one hour; the application then has to be approved again.
          </template>
        </p>
        <p class="warning started-it" role="note">
          Allow only if you started this connection yourself, just now, from {{ described.client.host }}. If you did
          not, press Deny.
        </p>
        <div class="actions">
          <button type="submit" :disabled="busy || finished || permissions.length === 0">Allow</button>
          <button type="button" class="secondary" :disabled="busy || finished" @click="decide('deny')">Deny</button>
        </div>
      </form>
    </template>
  </section>
</template>

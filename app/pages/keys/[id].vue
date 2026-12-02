<script setup lang="ts">
const route = useRoute()
const id = computed(() => String(route.params.id))

const caller = ref<CallerView | null>(null)
const form = ref<KeyForm>(emptyKeyForm())
const error = ref('')
const notice = ref('')
const busy = ref(false)
const loaded = ref(false)
const confirmRevoke = ref(false)

const revoked = computed(() => caller.value?.revoked_at != null)
const connection = computed(() => caller.value?.kind === 'oauth')
const state = computed(() => (caller.value ? keyState(caller.value) : 'active'))

function show(c: CallerView) {
  caller.value = c
  form.value = formOf(c)
}

// There is no route for one key: the list is read once and this key picked from it.
async function load() {
  error.value = ''
  try {
    const { callers } = await ownerCall<{ callers: CallerView[] }>('GET', '/callers')
    const found = callers.find(c => c.id === id.value)
    if (found) show(found)
    else error.value = 'There is no key or connection with this id.'
  }
  catch (e) {
    error.value = (e as Error).message
  }
  finally {
    loaded.value = true
  }
}

onMounted(load)

/** Only the fields that differ from what is stored, so the audit log names what really changed. */
function changes(): Record<string, unknown> {
  if (!caller.value) return {}
  const before = bodyOf(formOf(caller.value))
  const after = bodyOf(form.value)
  const out: Record<string, unknown> = {}
  for (const [field, value] of Object.entries(after)) {
    if (JSON.stringify(value) !== JSON.stringify(before[field])) out[field] = value
  }
  return out
}

/** Empties the field; nothing is sent until Save, so the page says so and drops a stale "Saved.". */
function removeExpiry() {
  form.value.expires = ''
  error.value = ''
  notice.value = 'The expiry is removed when you save.'
}

async function save() {
  error.value = ''
  notice.value = ''
  const patch = changes()
  if (Object.keys(patch).length === 0) {
    notice.value = 'Nothing has changed.'
    return
  }
  busy.value = true
  try {
    show((await ownerCall<{ caller: CallerView }>('PATCH', `/callers/${encodeURIComponent(id.value)}`, patch)).caller)
    notice.value = 'Saved.'
  }
  catch (e) {
    error.value = keyErrorText((e as Error).message)
  }
  finally {
    busy.value = false
  }
}

/** Revokes a key, or disconnects a connection (which also ends the tokens the application holds). */
async function revoke() {
  error.value = ''
  notice.value = ''
  busy.value = true
  try {
    const action = connection.value ? 'disconnect' : 'revoke'
    show((await ownerCall<{ caller: CallerView }>('POST', `/callers/${encodeURIComponent(id.value)}/${action}`)).caller)
    confirmRevoke.value = false
    notice.value = connection.value
      ? 'The connection is ended. The application is refused from now on, and its tokens no longer work.'
      : 'The key is revoked. Anything that uses it is refused from now on.'
  }
  catch (e) {
    error.value = (e as Error).message
  }
  finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="narrow">
    <p><NuxtLink to="/keys">← Keys</NuxtLink></p>
    <p v-if="!loaded">Loading…</p>
    <p v-if="error && !caller" class="error" role="alert">{{ error }}</p>

    <template v-if="caller">
      <h1>{{ caller.name }}</h1>
      <dl class="facts">
        <template v-if="connection">
          <dt>Kind</dt>
          <dd>connection (an application you approved)</dd>
          <dt>Application</dt>
          <dd>
            {{ caller.client_host }}
            <span v-if="caller.client_listed === false" class="badge warn">not on the client list</span>
          </dd>
          <dt>Application id</dt>
          <dd class="mono">{{ caller.client_id }}</dd>
        </template>
        <dt>State</dt>
        <dd>{{ state === 'revoked' ? `${stateText(caller)} ${when(caller.revoked_at)}` : state === 'expired' ? `expired ${when(caller.expires_at)}` : 'active' }}</dd>
        <dt>Created</dt>
        <dd>{{ when(caller.created_at) }}</dd>
        <dt>Last used</dt>
        <dd>{{ when(caller.last_used_at) }}</dd>
        <dt>Today</dt>
        <dd>{{ caller.usage.messages_today }} messages, {{ caller.usage.tapbacks_today }} tapbacks</dd>
        <template v-if="caller.shares_events_with.length">
          <dt>Shares events with</dt>
          <dd class="warning-text">{{ caller.shares_events_with.join(', ') }}: they receive the same inbound messages.</dd>
        </template>
      </dl>
      <template v-if="connection">
        <p v-if="revoked" class="hint">
          This connection is ended and cannot be changed here. The application can come back only by asking to connect
          again from its side, which you then approve.
        </p>
        <p v-else-if="state === 'expired'" class="hint">
          This connection has expired and is refused. Set a later expiry, or remove it, and save to use it again.
        </p>
      </template>
      <template v-else>
        <p v-if="revoked" class="hint">A revoked key cannot be changed or used again. Create a new key instead.</p>
        <p v-else-if="state === 'expired'" class="hint">This key has expired and is refused. Set a later expiry, or remove it, and save to use it again.</p>
      </template>

      <form class="stack" @submit.prevent="save">
        <KeyFields v-model="form" :disabled="revoked" :connection="connection" />
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <p v-if="notice" role="status">{{ notice }}</p>
        <div v-if="!revoked" class="actions">
          <button type="submit" :disabled="busy || anyoneWithBoth(form)">Save changes</button>
          <button v-if="form.expires" type="button" class="secondary" @click="removeExpiry">Remove the expiry</button>
        </div>
      </form>

      <section v-if="!revoked && connection" class="danger stack">
        <h2>Disconnect</h2>
        <p>
          Disconnecting ends this connection at once: the application's tokens stop working and it is refused. It can
          ask to connect again, and nothing is allowed until you approve that.
        </p>
        <div v-if="!confirmRevoke">
          <button type="button" class="danger-button" @click="confirmRevoke = true">Disconnect</button>
        </div>
        <div v-else class="actions">
          <span>Disconnect {{ caller.name }}?</span>
          <button type="button" class="danger-button" :disabled="busy" @click="revoke">Yes, disconnect it</button>
          <button type="button" class="secondary" @click="confirmRevoke = false">Cancel</button>
        </div>
      </section>
      <section v-else-if="!revoked" class="danger stack">
        <h2>Revoke</h2>
        <p>Revoking ends this key for good. Anything that uses it is refused at once.</p>
        <div v-if="!confirmRevoke">
          <button type="button" class="danger-button" @click="confirmRevoke = true">Revoke this key</button>
        </div>
        <div v-else class="actions">
          <span>Revoke {{ caller.name }}?</span>
          <button type="button" class="danger-button" :disabled="busy" @click="revoke">Yes, revoke it</button>
          <button type="button" class="secondary" @click="confirmRevoke = false">Cancel</button>
        </div>
      </section>
    </template>
  </section>
</template>

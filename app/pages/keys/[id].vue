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
    else error.value = 'There is no key with this id.'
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

async function revoke() {
  error.value = ''
  notice.value = ''
  busy.value = true
  try {
    show((await ownerCall<{ caller: CallerView }>('POST', `/callers/${encodeURIComponent(id.value)}/revoke`)).caller)
    confirmRevoke.value = false
    notice.value = 'The key is revoked. Anything that uses it is refused from now on.'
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
        <dt>State</dt>
        <dd>{{ state === 'revoked' ? `revoked ${when(caller.revoked_at)}` : state === 'expired' ? `expired ${when(caller.expires_at)}` : 'active' }}</dd>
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
      <p v-if="revoked" class="hint">A revoked key cannot be changed or used again. Create a new key instead.</p>
      <p v-else-if="state === 'expired'" class="hint">This key has expired and is refused. Set a later expiry, or remove it, and save to use it again.</p>

      <form class="stack" @submit.prevent="save">
        <KeyFields v-model="form" :disabled="revoked" />
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <p v-if="notice" role="status">{{ notice }}</p>
        <div v-if="!revoked" class="actions">
          <button type="submit" :disabled="busy || anyoneWithBoth(form)">Save changes</button>
          <button v-if="form.expires" type="button" class="secondary" @click="removeExpiry">Remove the expiry</button>
        </div>
      </form>

      <section v-if="!revoked" class="danger stack">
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

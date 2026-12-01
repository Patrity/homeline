<script setup lang="ts">
interface Status {
  backend: { state: 'unknown' | 'ok' | 'down' | 'unsupported' | 'helper_disconnected'; version: string | null; private_api: boolean | null; helper_connected: boolean | null; checked_at: string | null }
  feed: { connected: boolean; last_event_at: string | null }
  queue: { queued: number; sending: number; oldest_queued_at: string | null }
  events: { last: number; last_at: string | null }
  callers: { active: number }
  retention: { last_pruned_at: string | null }
}

const BACKEND: Record<Status['backend']['state'], string> = {
  ok: 'Working',
  down: 'Down: messages wait in the queue',
  unsupported: 'Unsupported version: messaging is refused',
  helper_disconnected: 'Private API helper not connected: messages wait in the queue',
  unknown: 'Not checked yet',
}

// Loaded once: each read is audited, so it is refreshed only on request.
const status = ref<Status | null>(null)
const error = ref('')
const loading = ref(false)
const readAt = ref<string | null>(null)

async function load() {
  error.value = ''
  loading.value = true
  try {
    status.value = await ownerCall<Status>('GET', '/status')
    readAt.value = new Date().toISOString()
  }
  catch (e) {
    error.value = (e as Error).message
  }
  finally {
    loading.value = false
  }
}

onMounted(load)

const yesNo = (v: boolean | null) => v === null ? 'unknown' : v ? 'yes' : 'no'
</script>

<template>
  <section class="narrow">
    <div class="title-row">
      <h1>Status</h1>
      <button type="button" class="secondary" :disabled="loading" @click="load">Refresh</button>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="loading && !status">Loading…</p>
    <template v-if="status">
      <p class="hint">Read {{ when(readAt) }}.</p>

      <h2>Messages backend</h2>
      <dl class="facts">
        <dt>State</dt>
        <dd>
          <span :class="status.backend.state === 'ok' ? 'badge ok' : 'badge bad'">{{ status.backend.state === 'ok' ? 'OK' : 'Problem' }}</span>
          {{ BACKEND[status.backend.state] }}
        </dd>
        <dt>Version</dt>
        <dd>{{ status.backend.version ?? 'unknown' }}</dd>
        <dt>Private API</dt>
        <dd>{{ yesNo(status.backend.private_api) }}</dd>
        <dt>Helper connected</dt>
        <dd>{{ yesNo(status.backend.helper_connected) }}</dd>
        <dt>Last checked</dt>
        <dd>{{ when(status.backend.checked_at) }}</dd>
      </dl>

      <h2>Live feed</h2>
      <dl class="facts">
        <dt>Connected</dt>
        <dd>
          <span :class="status.feed.connected ? 'badge ok' : 'badge bad'">{{ status.feed.connected ? 'Yes' : 'No' }}</span>
          <span v-if="!status.feed.connected"> Inbound messages are picked up by the catch-up scan until it reconnects.</span>
        </dd>
        <dt>Last event</dt>
        <dd>{{ when(status.feed.last_event_at) }}</dd>
      </dl>

      <h2>Send queue</h2>
      <dl class="facts">
        <dt>Waiting</dt>
        <dd>{{ status.queue.queued }}</dd>
        <dt>Being sent</dt>
        <dd>{{ status.queue.sending }}</dd>
        <dt>Oldest waiting since</dt>
        <dd>{{ when(status.queue.oldest_queued_at) }}</dd>
      </dl>

      <h2>Events and keys</h2>
      <dl class="facts">
        <dt>Last event number</dt>
        <dd>{{ status.events.last }}</dd>
        <dt>Last event at</dt>
        <dd>{{ when(status.events.last_at) }}</dd>
        <dt>Active keys</dt>
        <dd>{{ status.callers.active }}</dd>
        <dt>Old entries last removed</dt>
        <dd>{{ when(status.retention.last_pruned_at) }}</dd>
      </dl>
    </template>
  </section>
</template>

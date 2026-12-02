<script setup lang="ts">
// Loaded once: each read of the list writes an audit entry, so it is refreshed only on request.
const callers = ref<CallerView[] | null>(null)
const error = ref('')
const loading = ref(false)

async function load() {
  error.value = ''
  loading.value = true
  try {
    callers.value = (await ownerCall<{ callers: CallerView[] }>('GET', '/callers')).callers
  }
  catch (e) {
    error.value = (e as Error).message
  }
  finally {
    loading.value = false
  }
}

onMounted(load)
</script>

<template>
  <section>
    <div class="title-row">
      <h1>Keys</h1>
      <div class="actions">
        <button type="button" class="secondary" :disabled="loading" @click="load">Refresh</button>
        <NuxtLink to="/keys/new" class="button">New key</NuxtLink>
      </div>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="loading && !callers">Loading…</p>
    <p v-else-if="callers && callers.length === 0">No keys yet. Create one for each script or service that uses Homeline.</p>
    <div v-else-if="callers" class="table-wrap">
      <table>
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">May</th>
            <th scope="col">Talks to</th>
            <th scope="col">Today</th>
            <th scope="col">Last used</th>
            <th scope="col">State</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="c in callers" :key="c.id" :class="{ inactive: keyState(c) !== 'active' }">
            <td>
              <NuxtLink :to="`/keys/${encodeURIComponent(c.id)}`">{{ c.name }}</NuxtLink>
              <template v-if="c.kind === 'oauth'">
                <span class="badge kind">connection</span>
                <br><span class="hint">{{ c.client_host }}</span>
                <span v-if="c.client_listed === false" class="badge warn">not on the client list</span>
              </template>
            </td>
            <td>{{ c.permissions.length ? c.permissions.join(', ') : 'nothing' }}</td>
            <td>
              <span v-if="c.anyone" class="badge warn">anyone</span>
              <span v-else-if="c.recipients.length === 0">nobody</span>
              <span v-else>{{ c.recipients.join(', ') }}</span>
            </td>
            <td class="num">{{ c.usage.messages_today }} / {{ c.limits.daily_cap }}<span v-if="c.usage.tapbacks_today"> ({{ c.usage.tapbacks_today }} tapbacks)</span></td>
            <td class="nowrap">{{ when(c.last_used_at) }}</td>
            <td>
              {{ stateText(c) }}
              <span v-if="c.shares_events_with.length" class="badge warn" :title="`Also receive these events: ${c.shares_events_with.join(', ')}`">
                ! shares events with {{ c.shares_events_with.join(', ') }}
              </span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-if="callers?.some(c => c.kind === 'oauth')" class="hint">
      A connection is an application you approved through its own sign-in (OAuth), shown with the address it came from.
    </p>
    <p v-if="callers?.some(c => c.shares_events_with.length)" class="hint">
      "Shares events" means another key with the events permission can see the same chat, so both receive every
      inbound message in it.
    </p>
  </section>
</template>

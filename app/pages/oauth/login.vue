<script setup lang="ts">
import type { SignInRefusal } from '~/components/SignInForm.vue'

// The sign-in page an OAuth authorization is sent to when the browser has no session. Its URL carries the query the
// library signed; it is read from this page's own address into component state and sent only back to this server,
// in the sign-in requests (as the library expects) or in the address of its authorize route. It is never stored,
// logged or shown.
const query = ref('')
const state = ref<'checking' | 'form' | 'expired' | 'totp' | 'leaving' | 'error'>('checking')
const error = ref('')

/** The parameters the library adds when it signs a query; the rest is the authorization request as the client made it. */
const SIGNING_PARAMETERS = ['sig', 'exp', 'ba_iat', 'ba_param', 'ba_pl']

/** Whether the query has a signature and an expiry still ahead. The server checks the signature; this only saves a step. */
function looksCurrent(search: string): boolean {
  const params = new URLSearchParams(search)
  const exp = Number(params.get('exp'))
  return params.has('sig') && params.has('client_id') && Number.isFinite(exp) && exp * 1000 > Date.now()
}

/**
 * The authorization request again, as the client made it, for an owner who is already signed in: the library checks
 * it afresh (the client, PKCE, TOTP) and sends the browser on to the consent page with a newly signed query.
 */
function authorizeAgain(search: string): string {
  const params = new URLSearchParams(search)
  for (const name of SIGNING_PARAMETERS) params.delete(name)
  return `/api/auth/oauth2/authorize?${params}`
}

/** Goes on to `url`, unless it is an address no page should open (see navigateAway). */
function leave(url: string) {
  state.value = 'leaving'
  query.value = ''
  if (!navigateAway(url)) {
    error.value = REFUSED_NAVIGATION
    state.value = 'error'
  }
}

onMounted(async () => {
  resetLeaving()
  const search = window.location.search.slice(1)
  if (!looksCurrent(search)) {
    state.value = 'expired'
    return
  }
  query.value = search
  let who: Awaited<ReturnType<typeof fetchMe>>
  try {
    who = await fetchMe()
  }
  catch (e) {
    error.value = (e as Error).message
    state.value = 'error'
    return
  }
  if (who === 'disabled') return
  if (who === null) {
    state.value = 'form'
    return
  }
  if (!who.totp_enabled) {
    state.value = 'totp'
    return
  }
  // Already signed in with TOTP: go straight on.
  leave(authorizeAgain(search))
})

onBeforeUnmount(() => {
  query.value = ''
})

/** The library refuses a query whose signature does not match or whose time is up: the link has expired. */
function explain(failed: SignInRefusal): string | null {
  if (failed.error === 'invalid_signature') state.value = 'expired'
  return null
}

function verified(url: string | null) {
  if (url === null) {
    error.value = 'You are signed in, but the connection did not continue. Start it again from the application.'
    state.value = 'error'
    return
  }
  leave(url)
}

function totpRequired() {
  state.value = 'totp'
  // The password step signed the owner in, without a second factor: the header shows Sign out.
  fetchMe().catch(() => {})
}
</script>

<template>
  <section class="narrow">
    <h1>Sign in to connect an application</h1>

    <template v-if="state === 'expired'">
      <p class="error" role="alert">This sign-in link has expired or is not valid.</p>
      <p>Start the connection again from the application that asked for it.</p>
    </template>

    <template v-else-if="state === 'totp'">
      <p class="warning" role="alert">
        Two-factor sign-in must be set up before an application can connect to Homeline.
      </p>
      <p><NuxtLink to="/setup">Set up two-factor sign-in</NuxtLink></p>
      <p class="hint">When that is done, start the connection again from the application: this request cannot be resumed.</p>
    </template>

    <template v-else-if="state === 'error'">
      <p class="error" role="alert">{{ error }}</p>
    </template>

    <p v-else-if="state === 'checking' || state === 'leaving'" role="status">One moment…</p>

    <template v-else>
      <p>
        An application is asking to connect to Homeline. Sign in first; the next screen shows which application it is
        and what it would be allowed to do, and nothing is allowed until you approve it there.
      </p>
      <SignInForm :oauth-query="query" :explain="explain" @signed-in="totpRequired" @verified="verified" @totp-required="totpRequired" />
    </template>
  </section>
</template>

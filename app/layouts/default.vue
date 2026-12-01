<script setup lang="ts">
const { me, disabled } = useOwnerState()
const signingOut = ref(false)
const signOutError = ref('')

async function onSignOut() {
  signingOut.value = true
  signOutError.value = ''
  try {
    await signOut()
  }
  catch (e) {
    signOutError.value = (e as Error).message
  }
  finally {
    signingOut.value = false
  }
}
</script>

<template>
  <div class="shell">
    <header class="site-header">
      <NuxtLink to="/" class="brand">Homeline</NuxtLink>
      <nav v-if="me?.totp_enabled && !disabled" aria-label="Main">
        <NuxtLink to="/keys">Keys</NuxtLink>
        <NuxtLink to="/audit">Audit</NuxtLink>
        <NuxtLink to="/status">Status</NuxtLink>
        <NuxtLink to="/account">Account</NuxtLink>
      </nav>
      <button v-if="me && !disabled" type="button" class="link-button" :disabled="signingOut" @click="onSignOut">
        Sign out
      </button>
    </header>
    <p v-if="signOutError" class="error" role="alert">{{ signOutError }}</p>
    <main>
      <section v-if="disabled">
        <h1>The web app is not configured</h1>
        <p>
          This Homeline server has its web app turned off. To use these pages, set
          <code>HOMELINE_BASE_URL</code> and <code>HOMELINE_AUTH_SECRET</code> on the server and restart it.
          Keys and the API work without them.
        </p>
      </section>
      <slot v-else />
    </main>
  </div>
</template>

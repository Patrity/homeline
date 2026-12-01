<script setup lang="ts">
const auth = useAuthClient()
const { me } = useOwnerState()

const current = ref('')
const next = ref('')
const repeat = ref('')
const error = ref('')
const notice = ref('')
const busy = ref(false)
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

onBeforeUnmount(() => {
  current.value = ''
  next.value = ''
  repeat.value = ''
})

async function change() {
  error.value = ''
  notice.value = ''
  if (next.value !== repeat.value) {
    error.value = 'The two new passwords are not the same.'
    return
  }
  if (next.value.length < 12) {
    error.value = 'The new password is too short: use at least 12 characters.'
    return
  }
  busy.value = true
  try {
    // Signs out every other browser; this one gets a new session.
    const { error: failed } = await auth.changePassword({ currentPassword: current.value, newPassword: next.value, revokeOtherSessions: true })
    if (failed) {
      error.value = authErrorMessage(failed, 'The password was not changed.')
      return
    }
    current.value = ''
    next.value = ''
    repeat.value = ''
    notice.value = 'The password is changed. Other browsers signed in as you have been signed out.'
  }
  finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="narrow">
    <h1>Account</h1>
    <p v-if="me">Signed in as {{ me.email }}.</p>

    <h2>Change the password</h2>
    <form class="stack" @submit.prevent="change">
      <!-- For password managers: the account the new password belongs to. -->
      <input type="email" name="username" autocomplete="username" :value="me?.email ?? ''" readonly hidden>
      <div class="field">
        <label for="current">Current password</label>
        <input id="current" v-model="current" type="password" autocomplete="current-password" required>
      </div>
      <div class="field">
        <label for="new">New password</label>
        <input id="new" v-model="next" type="password" autocomplete="new-password" minlength="12" required>
        <p class="hint">At least 12 characters.</p>
      </div>
      <div class="field">
        <label for="repeat">New password again</label>
        <input id="repeat" v-model="repeat" type="password" autocomplete="new-password" minlength="12" required>
      </div>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p v-if="notice" role="status">{{ notice }}</p>
      <div>
        <button type="submit" :disabled="busy">Change the password</button>
      </div>
    </form>

    <h2>Sign out</h2>
    <p>
      <button type="button" class="secondary" :disabled="signingOut" @click="onSignOut">Sign out of this browser</button>
    </p>
    <p v-if="signOutError" class="error" role="alert">{{ signOutError }}</p>
  </section>
</template>

<script setup lang="ts">
const auth = useAuthClient()
const { me } = useOwnerState()

const step = ref<'password' | 'code'>('password')
const useBackup = ref(false)
const email = ref('')
const password = ref('')
const code = ref('')
const error = ref('')
const busy = ref(false)

onMounted(() => {
  resetLeaving()
  me.value = null
})
onBeforeUnmount(() => {
  password.value = ''
  code.value = ''
})

async function signIn() {
  error.value = ''
  busy.value = true
  try {
    const { data, error: failed } = await auth.signIn.email({ email: email.value.trim(), password: password.value })
    if (failed) {
      error.value = authErrorMessage(failed, 'Sign-in failed.')
      return
    }
    password.value = ''
    if (data && 'twoFactorRedirect' in data && data.twoFactorRedirect) {
      step.value = 'code'
      return
    }
    // Signed in without a second factor: TOTP is not set up yet, and the setup page is where the middleware sends us.
    await navigateTo('/keys')
  }
  finally {
    busy.value = false
  }
}

async function verify() {
  error.value = ''
  busy.value = true
  try {
    const entered = code.value.trim()
    const { error: failed } = useBackup.value
      ? await auth.twoFactor.verifyBackupCode({ code: entered })
      : await auth.twoFactor.verifyTotp({ code: entered.replace(/\s+/g, '') })
    if (failed) {
      error.value = authErrorMessage(failed, 'The code was not accepted.')
      return
    }
    code.value = ''
    await navigateTo('/keys')
  }
  finally {
    busy.value = false
  }
}

function toggleBackup() {
  useBackup.value = !useBackup.value
  code.value = ''
  error.value = ''
}

function startAgain() {
  step.value = 'password'
  code.value = ''
  error.value = ''
  useBackup.value = false
}
</script>

<template>
  <section class="narrow">
    <h1>Sign in</h1>

    <form v-if="step === 'password'" class="stack" @submit.prevent="signIn">
      <div class="field">
        <label for="email">Email</label>
        <input id="email" v-model="email" type="email" autocomplete="username" required>
      </div>
      <div class="field">
        <label for="password">Password</label>
        <input id="password" v-model="password" type="password" autocomplete="current-password" required>
      </div>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div>
        <button type="submit" :disabled="busy">Sign in</button>
      </div>
    </form>

    <form v-else class="stack" @submit.prevent="verify">
      <p v-if="!useBackup">Enter the six-digit code from your authenticator app.</p>
      <p v-else>Enter one of the backup codes you stored when you set up two-factor sign-in. Each works once.</p>
      <div class="field">
        <label for="code">{{ useBackup ? 'Backup code' : 'Code' }}</label>
        <input
          v-if="!useBackup"
          id="code"
          v-model="code"
          type="text"
          inputmode="numeric"
          autocomplete="one-time-code"
          pattern="[0-9 ]{6,7}"
          maxlength="7"
          required
        >
        <input v-else id="code" v-model="code" type="text" autocomplete="off" spellcheck="false" required>
      </div>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div class="actions">
        <button type="submit" :disabled="busy">Verify</button>
        <button type="button" class="link-button" @click="toggleBackup">
          {{ useBackup ? 'Use the authenticator code' : 'Use a backup code' }}
        </button>
        <button type="button" class="link-button" @click="startAgain">Start again</button>
      </div>
    </form>
  </section>
</template>

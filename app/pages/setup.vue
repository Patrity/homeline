<script setup lang="ts">
import { encode } from 'uqr'

const auth = useAuthClient()
const { me } = useOwnerState()

// The TOTP URI, its secret and the backup codes are secrets: they live in this component only and are cleared when
// it goes away.
const step = ref<'password' | 'scan' | 'codes'>('password')
const password = ref('')
const totpUri = ref('')
const backupCodes = ref<string[]>([])
const code = ref('')
const stored = ref(false)
const error = ref('')
const busy = ref(false)

const secret = computed(() => {
  if (!totpUri.value) return ''
  try {
    return new URL(totpUri.value).searchParams.get('secret') ?? ''
  }
  catch {
    return ''
  }
})

/** The QR code as one SVG path: a unit square for each dark module, with a four-module quiet zone. */
const qr = computed(() => {
  if (!totpUri.value) return null
  const { data, size } = encode(totpUri.value, { border: 4 })
  let d = ''
  data.forEach((row, y) => row.forEach((dark, x) => {
    if (dark) d += `M${x} ${y}h1v1h-1z`
  }))
  return { d, size }
})

onBeforeUnmount(() => {
  password.value = ''
  totpUri.value = ''
  backupCodes.value = []
  code.value = ''
})

async function start() {
  error.value = ''
  busy.value = true
  try {
    const { data, error: failed } = await auth.twoFactor.enable({ password: password.value, method: 'totp' })
    if (failed || !data || data.method !== 'totp') {
      error.value = authErrorMessage(failed, 'Two-factor sign-in could not be started.')
      return
    }
    password.value = ''
    totpUri.value = data.totpURI
    backupCodes.value = data.backupCodes
    step.value = 'scan'
  }
  finally {
    busy.value = false
  }
}

async function confirm() {
  error.value = ''
  busy.value = true
  try {
    const { error: failed } = await auth.twoFactor.verifyTotp({ code: code.value.replace(/\s+/g, '') })
    if (failed) {
      error.value = authErrorMessage(failed, 'The code was not accepted.')
      return
    }
    code.value = ''
    totpUri.value = ''
    step.value = 'codes'
  }
  finally {
    busy.value = false
  }
}

async function finish() {
  backupCodes.value = []
  if (me.value) me.value = { ...me.value, totp_enabled: true }
  await navigateTo('/keys')
}
</script>

<template>
  <section class="narrow">
    <h1>Set up two-factor sign-in</h1>
    <p>Homeline needs a code from an authenticator app at every sign-in. Nothing else is available until this is done.</p>

    <form v-if="step === 'password'" class="stack" @submit.prevent="start">
      <!-- For password managers: the account the password belongs to. -->
      <input type="email" name="username" autocomplete="username" :value="me?.email ?? ''" readonly hidden>
      <div class="field">
        <label for="password">Your password</label>
        <input id="password" v-model="password" type="password" autocomplete="current-password" required>
      </div>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div>
        <button type="submit" :disabled="busy">Continue</button>
      </div>
    </form>

    <form v-else-if="step === 'scan'" class="stack" @submit.prevent="confirm">
      <p>Scan this code with your authenticator app, or type the secret below into it.</p>
      <svg
        v-if="qr"
        class="qr"
        :viewBox="`0 0 ${qr.size} ${qr.size}`"
        role="img"
        aria-label="QR code for your authenticator app"
        shape-rendering="crispEdges"
      >
        <rect :width="qr.size" :height="qr.size" fill="#fff" />
        <path :d="qr.d" fill="#000" />
      </svg>
      <div class="field">
        <label for="secret">Secret</label>
        <textarea id="secret" class="mono" :value="secret" rows="2" readonly spellcheck="false" @focus="($event.target as HTMLTextAreaElement).select()" />
      </div>
      <div class="field">
        <label for="code">The six-digit code your app shows</label>
        <input id="code" v-model="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required>
      </div>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div>
        <button type="submit" :disabled="busy">Confirm</button>
      </div>
    </form>

    <div v-else class="stack">
      <p>Two-factor sign-in is on.</p>
      <p>
        These backup codes each let you sign in once without your authenticator. Store them somewhere safe now:
        they cannot be shown again, and this web app cannot make new ones.
      </p>
      <p class="hint">
        If you lose both your authenticator and these codes, the way back in is on the machine that runs Homeline:
        <code>owner reset</code>, then <code>owner create</code>.
      </p>
      <ul class="codes mono" aria-label="Backup codes">
        <li v-for="c in backupCodes" :key="c">{{ c }}</li>
      </ul>
      <label class="check">
        <input v-model="stored" type="checkbox">
        I have stored these
      </label>
      <div>
        <button type="button" :disabled="!stored" @click="finish">Continue</button>
      </div>
    </div>
  </section>
</template>

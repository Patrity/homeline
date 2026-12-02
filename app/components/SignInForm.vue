<script setup lang="ts">
/** A refusal from the sign-in routes, as better-auth's client hands it over (the answer's JSON fields included). */
export interface SignInRefusal {
  status?: number
  code?: string
  message?: string
  error?: string
}

// The sign-in form of both sign-in pages: the password, then the six-digit code or a backup code. With `oauthQuery`
// (the signed query of an OAuth authorization, from the page's own URL), both steps carry it as `oauth_query`, which
// is how the library resumes the authorization once the owner is signed in; the code step then answers where to go.
const props = defineProps<{
  oauthQuery?: string
  /** A message for a refusal this page words itself, or null to use the usual one. */
  explain?: (error: SignInRefusal) => string | null
}>()
const emit = defineEmits<{
  /** The password was accepted and no second factor was asked for (TOTP is not set up). */
  'signed-in': []
  /** The second factor was accepted. `url` is where the library says to go next, when it says. */
  'verified': [url: string | null]
  /** The library refused to go on because TOTP is not set up (an OAuth authorization only). */
  'totp-required': []
}>()

const auth = useAuthClient()

const step = ref<'password' | 'code'>('password')
const useBackup = ref(false)
const email = ref('')
const password = ref('')
const code = ref('')
const error = ref('')
const busy = ref(false)

onBeforeUnmount(() => {
  password.value = ''
  code.value = ''
})

/** The signed query in the body, when there is one. */
function withQuery<T extends object>(body: T): T {
  return props.oauthQuery ? { ...body, oauth_query: props.oauthQuery } : body
}

function refused(failed: SignInRefusal, fallback: string) {
  if (failed.code === 'TOTP_REQUIRED') {
    emit('totp-required')
    return
  }
  error.value = props.explain?.(failed) ?? authErrorMessage(failed, fallback)
}

/** Where the answer says to go: the URL of a `{ redirect: true, url }` answer, else null. */
function destination(data: unknown): string | null {
  const answer = data as { redirect?: unknown; url?: unknown } | null
  return answer?.redirect === true && typeof answer.url === 'string' ? answer.url : null
}

async function signIn() {
  error.value = ''
  busy.value = true
  try {
    const body = withQuery({ email: email.value.trim(), password: password.value })
    const { data, error: failed } = await auth.signIn.email(body)
    if (failed) {
      refused(failed, 'Sign-in failed.')
      return
    }
    password.value = ''
    if (data && 'twoFactorRedirect' in data && data.twoFactorRedirect) {
      step.value = 'code'
      return
    }
    emit('signed-in')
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
    const { data, error: failed } = useBackup.value
      ? await auth.twoFactor.verifyBackupCode(withQuery({ code: entered }))
      : await auth.twoFactor.verifyTotp(withQuery({ code: entered.replace(/\s+/g, '') }))
    if (failed) {
      refused(failed, 'The code was not accepted.')
      return
    }
    code.value = ''
    emit('verified', destination(data))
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
</template>

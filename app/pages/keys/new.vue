<script setup lang="ts">
const name = ref('')
const form = ref<KeyForm>(emptyKeyForm())
const error = ref('')
const busy = ref(false)

// The key is shown once. It lives in this component only: never in a store, the URL or browser storage, and
// leaving the page loses it.
const created = ref<{ name: string; key: string } | null>(null)
const copied = ref('')
const keyField = ref<HTMLInputElement | null>(null)

onBeforeUnmount(() => {
  created.value = null
})

async function create() {
  error.value = ''
  busy.value = true
  try {
    const answer = await ownerCall<{ caller: CallerView; key: string }>('POST', '/callers', { name: name.value.trim(), ...bodyOf(form.value) })
    created.value = { name: answer.caller.name, key: answer.key }
    name.value = ''
    form.value = emptyKeyForm()
  }
  catch (e) {
    error.value = keyErrorText((e as Error).message)
  }
  finally {
    busy.value = false
  }
}

async function copy() {
  if (!created.value) return
  try {
    await navigator.clipboard.writeText(created.value.key)
    copied.value = 'Copied.'
  }
  catch {
    keyField.value?.select()
    copied.value = 'Copying was refused by the browser: the key is selected, copy it yourself.'
  }
}
</script>

<template>
  <section class="narrow">
    <template v-if="created">
      <h1>Key created: {{ created.name }}</h1>
      <div class="field">
        <label for="key">The key</label>
        <input id="key" ref="keyField" class="mono" :value="created.key" type="text" readonly spellcheck="false" @focus="($event.target as HTMLInputElement).select()">
      </div>
      <div class="actions">
        <button type="button" @click="copy">Copy</button>
        <span role="status">{{ copied }}</span>
      </div>
      <p class="warning">This key cannot be shown again. Copy it now and store it where the script or service that uses it can read it.</p>
      <p>Send it in the <code>Authorization: Bearer</code> header, never in a URL.</p>
      <p><NuxtLink to="/keys">Back to the keys</NuxtLink></p>
    </template>

    <template v-else>
      <h1>New key</h1>
      <form class="stack" @submit.prevent="create">
        <div class="field">
          <label for="name">Name</label>
          <input id="name" v-model="name" type="text" required maxlength="64" pattern="[A-Za-z0-9 ._\-]{1,64}" autocomplete="off">
          <p class="hint">What uses this key, such as alerts or backup-script. Letters, digits, space, dot, underscore or hyphen.</p>
        </div>
        <KeyFields v-model="form" />
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <div class="actions">
          <button type="submit" :disabled="busy || anyoneWithBoth(form)">Create key</button>
          <NuxtLink to="/keys">Cancel</NuxtLink>
        </div>
      </form>
    </template>
  </section>
</template>

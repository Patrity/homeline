<script setup lang="ts">
const form = defineModel<KeyForm>({ required: true })
// `connection`: the form of an OAuth connection, which can never be set to anyone.
const props = defineProps<{ disabled?: boolean; connection?: boolean }>()

const both = computed(() => anyoneWithBoth(form.value))
const what = computed(() => (props.connection ? 'connection' : 'key'))
</script>

<template>
  <fieldset class="stack" :disabled="disabled">
    <legend>What it may do</legend>
    <label v-for="p in PERMISSIONS" :key="p.name" class="check">
      <input v-model="form.permissions" type="checkbox" :value="p.name">
      <span><strong>{{ p.name }}</strong>: {{ p.text }}</span>
    </label>
    <p v-if="form.permissions.length === 0" class="hint">A {{ what }} with no permission can do nothing.</p>
    <p v-if="connection" class="hint">
      A permission you add here takes effect only after the application connects again (the permissions it was given
      travel with its access). One you remove stops at once.
    </p>
  </fieldset>

  <fieldset class="stack" :disabled="disabled">
    <legend>Who it may talk to</legend>
    <label v-if="!connection" class="check">
      <input v-model="form.anyone" type="checkbox">
      <span>Anyone</span>
    </label>
    <p v-if="form.anyone" class="warning" role="note">
      Anyone means any person or chat at all, including people you have never written to. A key like this can send to,
      or read from, everyone this account talks to. Prefer a list.
    </p>
    <p v-if="both" class="error" role="alert">
      A key set to anyone may hold sending permissions (send, react, presence) or reading permissions (read, events),
      not both. Untick one kind, or use a list of people instead of anyone.
    </p>
    <div v-if="!form.anyone" class="field">
      <label for="recipients">People and chats, one per line</label>
      <textarea id="recipients" v-model="form.recipients" rows="4" spellcheck="false" autocomplete="off" />
      <p class="hint">A phone number such as +15555550100, an email address such as name@example.com, or a group as chat:&lt;id&gt;.</p>
    </div>
  </fieldset>

  <fieldset class="stack" :disabled="disabled">
    <legend>Limits</legend>
    <div class="grid">
      <div class="field">
        <label for="rate">Per minute</label>
        <input id="rate" v-model.number="form.ratePerMinute" type="number" min="1" max="600" step="1" required>
      </div>
      <div class="field">
        <label for="daily">Per day</label>
        <input id="daily" v-model.number="form.dailyCap" type="number" min="1" max="100000" step="1" required>
      </div>
      <div class="field">
        <label for="maxlength">Longest text (characters)</label>
        <input id="maxlength" v-model.number="form.maxLength" type="number" min="1" max="20000" step="1" required>
      </div>
    </div>
    <div class="field">
      <label for="prefix">Text prefix (optional)</label>
      <input id="prefix" v-model="form.prefix" type="text" maxlength="64" autocomplete="off">
      <p class="hint">Put in front of every text this {{ what }} sends, so you can tell where it came from.</p>
    </div>
    <div class="field">
      <label for="expires">Expires (optional, your local time)</label>
      <input id="expires" v-model="form.expires" type="datetime-local">
      <p v-if="connection" class="hint">Leave empty for a connection that does not expire. You can disconnect it at any time.</p>
      <p v-else class="hint">Leave empty for a key that does not expire. You can revoke a key at any time.</p>
    </div>
  </fieldset>
</template>

<script setup lang="ts">
const { me } = useOwnerState()

onMounted(() => {
  resetLeaving()
  me.value = null
})

// Signed in without a second factor: TOTP is not set up yet, and the setup page is where the middleware sends us.
const toKeys = () => navigateTo('/keys')
</script>

<template>
  <section class="narrow">
    <h1>Sign in</h1>
    <SignInForm @signed-in="toKeys" @verified="toKeys" />
  </section>
</template>

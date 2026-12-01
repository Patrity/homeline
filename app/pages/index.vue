<script setup lang="ts">
// The router redirects before any middleware runs, so "who am I" is asked once, for /keys.
definePageMeta({ redirect: '/keys' })
</script>

<template>
  <p>Opening the keys…</p>
</template>

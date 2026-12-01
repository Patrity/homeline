const present = value => (value?.trim() ? value.trim() : undefined)

/** Where to listen. A missing, empty or whitespace-only value counts as unset. */
export function resolveListen(env) {
  return {
    host: present(env.NITRO_HOST) ?? present(env.HOMELINE_HOST) ?? '127.0.0.1',
    port: present(env.NITRO_PORT) ?? present(env.HOMELINE_PORT) ?? '4747',
  }
}

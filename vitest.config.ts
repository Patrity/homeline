import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    env: { TZ: 'America/New_York' },
    include: ['bin/**/*.test.mjs', 'core/**/*.test.ts', 'server/**/*.test.ts', 'scripts/**/*.test.ts'],
  },
})

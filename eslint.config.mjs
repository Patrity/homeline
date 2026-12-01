import withNuxt from './.nuxt/eslint.config.mjs'

export default withNuxt({
  files: ['core/**/*.ts'],
  rules: {
    'no-restricted-imports': ['error', {
      patterns: [
        'nuxt', 'nuxt/*', 'nitropack', 'nitropack/*', 'nitro', 'nitro/*',
        'h3', '#imports', '#app', '~/server/*', '~~/server/*',
        'better-auth', 'better-auth/*', '@better-auth/*',
        '@modelcontextprotocol/*',
      ],
    }],
  },
})

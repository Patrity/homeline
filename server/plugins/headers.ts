import { useCore } from '../utils/core'
import { transportSecurity } from '../utils/transport-security'

/**
 * Headers decided when the server runs, not when it is built: Strict-Transport-Security when the configured base URL
 * is https, on every answer; and no `x-powered-by`.
 */
export default defineNitroPlugin((nitroApp) => {
  let value: string | null = null
  let asked = false
  nitroApp.hooks.hook('beforeResponse', (event) => {
    removeResponseHeader(event, 'x-powered-by')
    // Never waits for the core: the health route answers while it is still starting. Answers sent before the core
    // is ready go without the header; every later one carries it.
    if (!asked) {
      asked = true
      useCore().then((core) => { value = transportSecurity(core.config.baseUrl) }, () => { asked = false })
    }
    if (value) setResponseHeader(event, 'strict-transport-security', value)
  })
})

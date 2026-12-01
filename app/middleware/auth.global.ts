/**
 * Navigation only: the server is the boundary and refuses whatever this lets through. It asks who is signed in once per
 * navigation and sends a visitor to sign-in, and an owner without TOTP to the setup page.
 */
export default defineNuxtRouteMiddleware(async (to) => {
  if (to.path === '/login') return

  let me: Awaited<ReturnType<typeof fetchMe>>
  try {
    me = await fetchMe()
  }
  catch {
    // Homeline could not answer; the page itself will show the error from its own request.
    return
  }
  if (me === 'disabled') return
  if (me === null) return navigateTo('/login')
  if (!me.totp_enabled && to.path !== '/setup') return navigateTo('/setup')
  if (me.totp_enabled && to.path === '/setup') return navigateTo('/keys')
})

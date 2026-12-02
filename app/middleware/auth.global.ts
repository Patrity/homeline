/**
 * Navigation only: the server is the boundary and refuses whatever this lets through. It asks who is signed in once per
 * navigation and sends a visitor to sign-in, and an owner without TOTP to the setup page.
 *
 * The two pages of an OAuth authorization: its sign-in page decides for itself (it goes straight on for a signed-in
 * owner). Its consent page sends a visitor, or an owner without TOTP, to that sign-in page with the query it came with.
 */
export default defineNuxtRouteMiddleware(async (to) => {
  if (to.path === '/login' || to.path === '/oauth/login') return

  let me: Awaited<ReturnType<typeof fetchMe>>
  try {
    me = await fetchMe()
  }
  catch {
    // Homeline could not answer; the page itself will show the error from its own request.
    return
  }
  if (me === 'disabled') return
  if (to.path === '/oauth/consent' && (me === null || !me.totp_enabled)) {
    // The query exactly as it came, so the library's signature still matches.
    const search = to.fullPath.split('#')[0]!.slice(to.path.length)
    return navigateTo(`/oauth/login${search}`)
  }
  if (me === null) return navigateTo('/login')
  if (!me.totp_enabled && to.path !== '/setup') return navigateTo('/setup')
  if (me.totp_enabled && to.path === '/setup') return navigateTo('/keys')
})

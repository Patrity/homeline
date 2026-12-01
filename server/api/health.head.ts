// The router has no GET fallback for HEAD; without this handler HEAD would reach the page renderer.
// Same status and content type as GET /api/health, no body.
export default defineEventHandler((event) => {
  setResponseStatus(event, 200)
  setResponseHeader(event, 'content-type', 'application/json')
  return ''
})

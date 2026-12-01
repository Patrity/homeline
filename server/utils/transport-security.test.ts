import { describe, expect, it } from 'vitest'
import { HSTS_VALUE, transportSecurity } from './transport-security'

describe('transportSecurity', () => {
  it('is sent for an https base URL', () => {
    expect(transportSecurity('https://homeline.example.com')).toBe(HSTS_VALUE)
    expect(HSTS_VALUE).toMatch(/^max-age=\d+$/)
  })
  it('is not sent for http or when no base URL is set', () => {
    expect(transportSecurity('http://127.0.0.1:4747')).toBeNull()
    expect(transportSecurity(null)).toBeNull()
  })
})

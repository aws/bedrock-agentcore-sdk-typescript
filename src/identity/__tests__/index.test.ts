import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { IdentityClient } from '../client.js'
import { withAccessToken, withApiKey, fromWorkloadIdentity, WorkloadIdentityCredentialsError } from '../index.js'

describe('Identity Module Exports', () => {
  let originalRegion: string | undefined

  beforeAll(() => {
    originalRegion = process.env.AWS_REGION
    process.env.AWS_REGION = 'us-west-2'
  })

  afterAll(() => {
    if (originalRegion) {
      process.env.AWS_REGION = originalRegion
    } else {
      delete process.env.AWS_REGION
    }
  })
  it('exports IdentityClient', () => {
    expect(IdentityClient).toBeDefined()
    expect(typeof IdentityClient).toBe('function')
  })

  it('exports withAccessToken', () => {
    expect(withAccessToken).toBeDefined()
    expect(typeof withAccessToken).toBe('function')
  })

  it('exports withApiKey', () => {
    expect(withApiKey).toBeDefined()
    expect(typeof withApiKey).toBe('function')
  })

  it('exports fromWorkloadIdentity', () => {
    expect(typeof fromWorkloadIdentity).toBe('function')
    expect(typeof fromWorkloadIdentity()).toBe('function')
  })

  it('exports WorkloadIdentityCredentialsError', () => {
    const error = new WorkloadIdentityCredentialsError('denied', 'accessDenied', { statusCode: 403 })
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ name: 'WorkloadIdentityCredentialsError', kind: 'accessDenied', statusCode: 403 })
  })

  it('allows creating IdentityClient instance', () => {
    const client = new IdentityClient()
    expect(client).toBeDefined()
  })
})

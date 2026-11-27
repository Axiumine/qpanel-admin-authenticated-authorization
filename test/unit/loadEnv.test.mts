import { describe, expect, it, vi } from 'vitest'

const loadEnvFiles = vi.fn()

vi.mock('../../src/env.mts', () => ({ loadEnvFiles }))

describe('loadEnv', () => {
  it('loads the workspace env files once, when it is imported, and with the defaults', async () => {
    expect(loadEnvFiles).not.toHaveBeenCalled()

    await import('../../src/loadEnv.mts')

    expect(loadEnvFiles).toHaveBeenCalledTimes(1)
    expect(loadEnvFiles).toHaveBeenCalledWith()
  })
})

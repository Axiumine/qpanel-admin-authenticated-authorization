import { afterEach, describe, expect, it, vi } from 'vitest'

// scripts/mutation-infra-check.mjs imported in this process, with the check it calls replaced: what is left is its wiring, the
// arguments in and the exit code out. test/unit/mutationInfra.test.mts runs it as a process over real reports.
const { main } = vi.hoisted(() => ({ main: vi.fn<(args: string[]) => number>() }))

vi.mock('../../scripts/mutation-infra.mjs', () => ({ main }))

describe('mutation-infra-check.mjs', () => {
  const { argv, exitCode } = process

  afterEach(() => {
    process.argv = argv
    process.exitCode = exitCode
    vi.resetModules()
  })

  it.each([0, 1])('hands the check the arguments after its own name and exits with its answer, %i', async (answer) => {
    main.mockReset().mockReturnValue(answer)
    process.argv = ['node', 'mutation-infra-check.mjs', 'somewhere.json', 'more']

    await import('../../scripts/mutation-infra-check.mjs')

    expect(main).toHaveBeenCalledExactlyOnceWith(['somewhere.json', 'more'])
    expect(process.exitCode).toBe(answer)
  })
})

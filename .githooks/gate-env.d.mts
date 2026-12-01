// The types of gate-env.mjs, for the test support and the tests that import it.

export interface GateEnvOptions {
  /** The repository the gate runs in: its env files are looked for from here, its package.json names its folder. */
  readonly tree: string
  readonly env: NodeJS.ProcessEnv
  /** What the gate cannot run without. */
  readonly names: readonly string[]
  /** Node's own `fetch` when absent. */
  readonly fetch?: (
    url: string,
    init: {
      readonly method: 'GET' | 'POST'
      readonly headers: Record<string, string>
      readonly body?: string
      readonly redirect: 'error'
      readonly signal: AbortSignal
    }
  ) => Promise<{ readonly ok: boolean; readonly status: number; json(): Promise<unknown> }>
  /** `console.error` when absent. */
  readonly print?: (line: string) => void
}

export declare function fillGateEnv(options: GateEnvOptions): Promise<string[]>

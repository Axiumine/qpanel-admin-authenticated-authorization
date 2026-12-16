// The types of gate-env.mjs, for the test support and the tests that import it.

export interface GateEnvOptions {
  /** The repository the gate runs in: its env files are looked for from here, its package.json names its folder. */
  readonly tree: string
  readonly env: NodeJS.ProcessEnv
  /** What the gate cannot run without. `QODANA_TOKEN` is taken from Infisical only. */
  readonly names: readonly string[]
  /** `console.error` when absent. */
  readonly print?: (line: string) => void
}

export declare function fillGateEnv(options: GateEnvOptions): Promise<string[]>

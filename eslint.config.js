import eslintConfig from '@axiumine/eslint-config-be'
import js from '@eslint/js'
import tsParser from '@typescript-eslint/parser'
import simpleImportSort from 'eslint-plugin-simple-import-sort'

// The shared config only covers `src/**`, so the test files and the vitest configs (outside src/) would be left
// without a TS parser. Here we reuse the same rules as the shared TypeScript block, but without `project`:
// tsconfig.json includes them, but the type-aware rules of the shared block are scoped to src/.
const sharedTsBlock = eslintConfig.find((c) => c.files?.includes('src/**/*.{d.ts,ts,cts,mts}'))

const CERTIFICATE_MESSAGE =
  'Certificate verification stays on. Trust a private CA from outside the process, with NODE_EXTRA_CA_CERTS=/path/to/ca.pem.'

export default [
  // Build and tool output, not sources. `.stryker-tmp` is the sandbox Stryker copies the whole repo into and only
  // removes on a clean exit, so an interrupted run leaves a second copy of every test file behind; `.qodana` is
  // the SARIF and the bundled HTML report `--results-dir` writes.
  { ignores: ['dist/**', 'coverage/**', '.stryker-tmp/**', 'reports/**', '.qodana/**'] },
  ...eslintConfig,
  // The test suites and the vitest configs. `@axiumine/eslint-config-be` matches `src/**` only, so without this
  // block `test/**/*.mts` matches no entry at all, and eslint answers an unmatched path by checking zero rules
  // and exiting 0: silence that reads as a pass.
  {
    files: ['test/**/*.mts', 'test/property/**/*.ts', 'vitest.*.mts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: { ecmaVersion: 'latest', sourceType: 'module' }
    },
    plugins: sharedTsBlock.plugins,
    // The shared TypeScript block carries `indent: ['error', 'tab']`, which only `src/**` ever escapes: the shared
    // config spreads eslint-config-prettier last, and that switches `indent` off there. Prettier alone owns indentation.
    rules: { ...sharedTsBlock.rules, indent: 'off' }
  },
  // The root-level JS files: this file, stryker.config.mjs and scripts/*.mjs. The shared config's JS block is
  // scoped to `src/**/*.{js,cjs,mjs}`, and a package whose sources are all .mts has no JS under src/ at all.
  //
  // `*.js` in flat config matches the config file's own directory only; it is NOT expanded to `**/*.js`, which is why
  // this is safe: a repo-wide JS block would also pick up the minified browser bundle Qodana writes under .qodana/.
  {
    files: ['*.js', '*.mjs', '*.cjs', 'scripts/*.mjs'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { console: 'readonly', process: 'readonly' } },
    plugins: { 'simple-import-sort': simpleImportSort },
    rules: {
      ...js.configs.recommended.rules,
      'simple-import-sort/imports': 'error',
      'simple-import-sort/exports': 'error'
    }
  },
  // Core `no-restricted-syntax`, in this file rather than in `@axiumine/eslint-config-be`: the shared package is a repo
  // outside qPanel and ships to unrelated consumers.
  //
  // Three selectors for `rejectUnauthorized` because the defect that matters is an assignment
  // (`options.rejectUnauthorized = false`), not only an object literal, and the computed form has a `key.value`
  // where the plain one has a `key.name`. Two for `NODE_TLS_REJECT_UNAUTHORIZED` because `process.env.X` parses
  // as an Identifier and `process.env['X']` as a Literal.
  //
  // `Math.random` is banned: a token, a key or an id is never drawn from it. The Redis commands that take a list of keys
  // are banned too: on a cluster `DEL a b` answers CROSSSLOT, and every helper of qpanel-common issues one command per key.
  {
    rules: {
      'no-restricted-syntax': [
        'error',
        { selector: "AssignmentExpression[left.property.name='rejectUnauthorized']", message: CERTIFICATE_MESSAGE },
        { selector: "Property[key.name='rejectUnauthorized']", message: CERTIFICATE_MESSAGE },
        { selector: "Property[key.value='rejectUnauthorized']", message: CERTIFICATE_MESSAGE },
        { selector: "MemberExpression[property.name='NODE_TLS_REJECT_UNAUTHORIZED']", message: CERTIFICATE_MESSAGE },
        { selector: "Literal[value='NODE_TLS_REJECT_UNAUTHORIZED']", message: CERTIFICATE_MESSAGE },
        {
          selector: "MemberExpression[object.name='Math'][property.name='random']",
          message: 'Never use Math.random: random values come from node:crypto (randomBytes, randomUUID).'
        },
        {
          selector: "CallExpression[callee.property.name='del'][arguments.length>1]",
          message: 'One key per Redis command: a multi-key DEL answers CROSSSLOT on a cluster.'
        },
        {
          selector: "CallExpression[callee.property.name='del'][arguments.0.type='ArrayExpression']",
          message: 'One key per Redis command: a multi-key DEL answers CROSSSLOT on a cluster.'
        }
      ]
    }
  }
]

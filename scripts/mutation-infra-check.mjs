#!/usr/bin/env node
// `yarn test:mutation` runs this straight after Stryker. Process wiring only: everything it decides is in mutation-infra.mjs.

import { main } from './mutation-infra.mjs'

process.exitCode = main(process.argv.slice(2))

#!/usr/bin/env node
// agentd command line. Phase 0: prints the version only.
import { VERSION } from './version.ts'

const [command] = process.argv.slice(2)
if (command === undefined || command === '--version' || command === 'version') {
  console.log(`agentd ${VERSION}`)
} else {
  console.error(`agentd: unknown command ${command}`)
  process.exitCode = 2
}

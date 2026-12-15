#!/usr/bin/env node
// agentd command line. This file only keeps stderr clean before anything else loads: Node prints
// ExperimentalWarnings (SQLite, type stripping) as free text, and agentd's stderr is JSON lines.
process.removeAllListeners('warning')
process.on('warning', (w) => {
  if (w.name === 'ExperimentalWarning') return
  process.stderr.write(`${JSON.stringify({ t: new Date().toISOString(), level: 'warn', msg: w.message, component: 'node', warning: w.name })}\n`)
})
await import('./cli-main.ts')

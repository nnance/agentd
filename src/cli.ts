#!/usr/bin/env node
// agentd command line.
import { parseArgs } from 'node:util'
import { ConfigError, loadConfig } from './config/index.ts'
import { Daemon } from './daemon.ts'
import { createLogger, errorText } from './log.ts'
import { VERSION } from './version.ts'

const usage = `usage: agentd <command>

  start [--config <path>]   run the daemon (default config: ./agentd.config.ts)
  version                   print the version`

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv
  if (command === undefined || command === '--version' || command === 'version') {
    console.log(`agentd ${VERSION}`)
    return 0
  }
  if (command === 'help' || command === '--help') {
    console.log(usage)
    return 0
  }
  if (command !== 'start') {
    console.error(`agentd: unknown command ${command}\n\n${usage}`)
    return 2
  }
  const { values } = parseArgs({ args: rest, options: { config: { type: 'string', short: 'c', default: 'agentd.config.ts' } } })
  const log = createLogger({ component: 'agentd' })
  let daemon: Daemon
  try {
    daemon = new Daemon(await loadConfig(values.config!), { log })
  } catch (e) {
    console.error(e instanceof ConfigError ? e.message : `agentd: ${errorText(e)}`)
    return 2
  }
  let stopping: Promise<void> | undefined
  const stop = (signal: string) => {
    if (stopping) {
      log.warn('second signal: exiting now', { signal })
      process.exit(130)
    }
    log.info('signal received', { signal })
    stopping = daemon.stop()
  }
  process.on('SIGINT', () => stop('SIGINT'))
  process.on('SIGTERM', () => stop('SIGTERM'))
  // local() timers and waits don't hold the event loop open (spike FU8): the daemon holds it.
  const keepAlive = setInterval(() => {}, 1 << 30)
  try {
    await daemon.start()
  } catch (e) {
    log.error('startup failed', { error: errorText(e) })
    clearInterval(keepAlive)
    await daemon.stop().catch(() => {})
    return 1
  }
  await new Promise<void>((resolve) => {
    const check = setInterval(() => {
      if (stopping) {
        clearInterval(check)
        void stopping.then(resolve)
      }
    }, 100)
  })
  clearInterval(keepAlive)
  return 0
}

process.exitCode = await main(process.argv.slice(2))

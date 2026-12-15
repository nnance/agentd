// agentd command line (loaded by cli.ts).
import { parseArgs } from 'node:util'
import { BoardAccessError } from './board/access.ts'
import { ConfigError, loadConfig } from './config/index.ts'
import { Daemon } from './daemon.ts'
import { doctor } from './doctor.ts'
import { createLogger, errorText } from './log.ts'
import { VERSION } from './version.ts'

const usage = `usage: agentd <command>

  start [--config <path>]   run the daemon (default config: ./agentd.config.ts)
  doctor [--config <path>]  check the board, each agent's channels, trust, Slack mirror and
                            harness login; exits 1 if something blocks an agent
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
  if (command !== 'start' && command !== 'doctor') {
    console.error(`agentd: unknown command ${command}\n\n${usage}`)
    return 2
  }
  let values: { config?: string }
  try {
    ;({ values } = parseArgs({ args: rest, options: { config: { type: 'string', short: 'c', default: 'agentd.config.ts' } } }))
  } catch (e) {
    console.error(`agentd: ${e instanceof Error ? e.message : String(e)}\n\n${usage}`)
    return 2
  }
  if (command === 'doctor') {
    try {
      const config = await loadConfig(values.config!)
      // local() timers and waits don't hold the event loop open: hold it for the checks.
      const keepAlive = setInterval(() => {}, 1 << 30)
      try {
        return await doctor(config)
      } finally {
        clearInterval(keepAlive)
      }
    } catch (e) {
      console.error(e instanceof ConfigError ? e.message : `agentd: ${errorText(e)}`)
      return 2
    }
  }
  const log = createLogger({ component: 'agentd' })
  let daemon: Daemon
  try {
    daemon = new Daemon(await loadConfig(values.config!), { log })
  } catch (e) {
    console.error(e instanceof ConfigError ? e.message : `agentd: ${errorText(e)}`)
    return 2
  }
  let stopping: Promise<void> | undefined
  let stopRequested!: () => void
  const stopSignal = new Promise<void>((r) => (stopRequested = r))
  const stop = (signal: string) => {
    if (stopping) {
      log.warn('second signal: exiting now', { signal })
      process.exit(130)
    }
    log.info('signal received', { signal })
    // stop() waits for a start in progress, so a signal during startup is safe.
    stopping = daemon.stop()
    stopRequested()
  }
  process.on('SIGINT', () => stop('SIGINT'))
  process.on('SIGTERM', () => stop('SIGTERM'))
  // local() timers and waits don't hold the event loop open (spike FU8): the daemon holds it.
  const keepAlive = setInterval(() => {}, 1 << 30)
  try {
    try {
      await daemon.start()
    } catch (e) {
      log.error('startup failed', { error: errorText(e, 1000), ...(e instanceof BoardAccessError ? { fix: e.fix } : {}) })
      if (!stopping) stopping = daemon.stop().catch(() => {})
      await stopping
      return 1
    }
    try {
      await Promise.race([stopSignal, daemon.fatal])
    } catch (e) {
      log.error('an agent worker died; exiting', { error: errorText(e) })
      await daemon.stop().catch(() => {})
      return 1
    }
    await stopping
    return 0
  } finally {
    clearInterval(keepAlive)
  }
}

process.exitCode = await main(process.argv.slice(2))

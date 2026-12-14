// Structured logging: one JSON object per line on stderr. Never log secrets or model output.
export type Level = 'debug' | 'info' | 'warn' | 'error'
export type Fields = Record<string, unknown>

const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export interface Logger {
  debug(msg: string, fields?: Fields): void
  info(msg: string, fields?: Fields): void
  warn(msg: string, fields?: Fields): void
  error(msg: string, fields?: Fields): void
  child(fields: Fields): Logger
}

export function createLogger(
  bound: Fields = {},
  options: { level?: Level; write?: (line: string) => void } = {},
): Logger {
  const min = order[options.level ?? (process.env.AGENTD_LOG_LEVEL as Level | undefined) ?? 'info'] ?? order.info
  const write = options.write ?? ((line: string) => process.stderr.write(line + '\n'))
  const emit = (level: Level, msg: string, fields?: Fields) => {
    if (order[level] < min) return
    write(JSON.stringify({ t: new Date().toISOString(), level, msg, ...bound, ...fields }))
  }
  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    child: (f) => createLogger({ ...bound, ...f }, options),
  }
}

/** A logger that drops everything, for tests. */
export const silentLogger: Logger = createLogger({}, { write: () => {} })

/** An error as a short string for logs and run records: message only, capped. */
export function errorText(e: unknown, max = 500): string {
  const s = e instanceof Error ? e.message : String(e)
  return s.length > max ? s.slice(0, max) + '…' : s
}

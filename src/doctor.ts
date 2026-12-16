// `agentd doctor`: what the owner runs when an agent (or Slack) doesn't answer. Reads only: it
// writes nothing to the board and sends no prompt to the harness (a login check only).
import type { GrantView } from '@vercel/board'
import { BoardAccessError, accessError, boardCli, checkOwner, findLock, identify, type BoardIdentity } from './board/access.ts'
import { channelsOf, openBoard, type OpenBoard } from './board/gateway.ts'
import { agentSettings, type AgentdConfig } from './config/index.ts'
import { createDriver } from './harness/index.ts'
import { harnessLogFile } from './harness/home.ts'
import type { HarnessDriver } from './harness/types.ts'
import { errorText, silentLogger } from './log.ts'
import { memoryChannel } from './memory/recorder.ts'
import { agentMemoryDir, memoryLocked, memoryStatus } from './memory/setup.ts'
import { sentInLastHour } from './runs/governor.ts'
import { checkSync, type SyncApi } from './slack/sync.ts'

export interface DoctorOptions {
  board?: OpenBoard
  driver?: (agent: string) => HarnessDriver
  syncApi?: SyncApi
  out?: (line: string) => void
}

/** Prints a report; resolves to the exit code: 0, or 1 when something blocks an agent. */
export async function doctor(config: AgentdConfig, o: DoctorOptions = {}): Promise<number> {
  const out = o.out ?? ((l: string) => console.log(l))
  const problems: string[] = []
  const problem = (agent: string | undefined, text: string) => {
    problems.push(agent ? `${agent}: ${text}` : text)
    out(`  PROBLEM: ${text}`)
  }
  const opened = o.board ?? openBoard(config.board)
  const team = opened.team
  const cli = boardCli(config.board)
  try {
    out(`board: ${config.board.name} (${config.board.kind}${config.board.url ? ` ${config.board.url}` : ''}${config.board.team ? `, team ${config.board.team}` : ''})`)
    let me: BoardIdentity
    try {
      me = await identify(team)
    } catch (e) {
      const access = accessError(e, config.board)
      problem(undefined, `can't use the board: ${access?.message ?? errorText(e)}`)
      if (access) out(`  fix: ${access.fix}`)
      return 1
    }
    out(`  you are ${me.actor} (${me.kind})${me.team ? ` on team ${me.team}` : ''}`)
    const owner = config.owner.actor ?? me.principal
    out(`  owner: ${owner}${config.owner.actor ? ' (owner.actor)' : ' (the person agentd signs in as)'}`)
    try {
      const c = checkOwner(config.owner.actor, me, config.board.kind)
      if (c.state === 'different') out(`  WARNING: ${c.warning}`)
    } catch (e) {
      problem(undefined, e instanceof Error ? e.message : String(e))
      if (e instanceof BoardAccessError) out(`  fix: ${e.fix}`)
    }
    if (config.board.kind === 'hosted' && me.kind !== 'person') problem(undefined, 'the board knows agentd as a deployment, not a person: private channels and Slack account links need `vercel login` as you')

    let grants: GrantView[] | undefined
    let grantsError: string | undefined
    if (config.board.kind !== 'dir') {
      try {
        grants = await team.grants()
      } catch (e) {
        grantsError = errorText(e, 200)
      }
    }

    for (const name of Object.keys(config.agents)) {
      const s = agentSettings(config, name)
      const ch = channelsOf(name)
      out('')
      out(`agent ${name}`)
      out(`  cwd: ${s.cwd ?? `${config.home}/agents/${name}/home (agentd's home for it)`}`)
      // Channels and who can get in.
      const exists = await channelExists(team, ch.chat)
      out(`  visibility: ${s.visibility}${exists ? '' : ' (channels not made yet: agentd makes them at its first start)'}`)
      if (grants) {
        const reaching = grants.filter((g) => Object.keys(g.can).some((at) => at === name || at.startsWith(`${name}/`)))
        const lock = findLock(grants, name)
        out(`  grants reaching ${name}/: ${reaching.length ? reaching.map((g) => `${g.id} (${g.principals.map((p) => p.kind).join('+')}: ${JSON.stringify(g.can[`${name}/`] ?? g.can[name] ?? '')})`).join(', ') : 'none'}`)
        if (s.visibility === 'private' && !lock && exists) problem(name, `configured private, but ${name}/ is open to everyone on the team; agentd won't start it. Close it: \`${cli(`grants create --user <your email> --can '${name}/=all'`)}\` then \`${cli(`grants create --everyone --can '${name}/=none'`)}\`, or set visibility: 'team'`)
        if (s.visibility === 'private' && !lock && !exists && reaching.length) problem(name, `grants ${reaching.map((g) => g.id).join(', ')} reach ${name}/ but none closes it; agentd won't make it private. See \`${cli(`grants`)}\``)
        if (s.visibility === 'team' && lock) problem(name, `configured team, but grant ${lock.id} closes ${name}/ to everyone; agentd won't open it. Revoke it (\`${cli(`grants revoke ${lock.id}`)}\`) or set visibility: 'private'`)
      } else if (grantsError) out(`  grants: can't read them (${grantsError})`)
      // Who it acts for.
      out(`  respondTo: ${s.respondTo}${s.allow.length ? `, plus ${s.allow.join(', ')}` : ''}; respondWhen: ${s.respondWhen}`)
      if (s.respondTo === 'anyone') out('  WARNING: anyone, including Slack users the board cannot verify, can drive this agent (full permissions, no sandbox)')
      if (exists) {
        try {
          const actor = await agentActor(team, name)
          const hour = actor ? await sentInLastHour(team, [ch.chat, ch.events], actor, s.sendsPerHour) : { count: 0 }
          out(`  sends in the last hour: ${hour.count} of ${s.sendsPerHour}${hour.count >= s.sendsPerHour ? ' (at the limit: new messages wait)' : ''}`)
        } catch (e) {
          out(`  sends in the last hour: unknown (${errorText(e, 120)})`)
        }
      }
      // Slack.
      if (s.slack) {
        const api = o.syncApi ?? (config.board.kind === 'hosted' ? team : undefined)
        if (!api) problem(name, `slack is configured (${s.slack.channel}), but only a hosted Vercel board runs Board's Slack mirror`)
        else {
          const st = await checkSync(api, ch.chat, s.slack, { create: false, board: config.board.name })
          const label = `  slack ${s.slack.channel}: `
          if (st.state === 'active') out(`${label}mirror ${st.id} active`)
          else if (st.state === 'pending') problem(name, `the Slack mirror ${st.id} is waiting to be accepted: run \`${st.accept}\` in ${s.slack.channel}`)
          else if (st.state === 'paused') problem(name, `the Slack mirror ${st.id} is paused${st.reason ? ` (${st.reason})` : ''}`)
          else if (st.state === 'elsewhere') problem(name, `${ch.chat} is mirrored with ${st.slackChannel} (${st.id}), not ${s.slack.channel}`)
          else if (st.state === 'taken') problem(name, `the Slack channel already mirrors another board channel${st.boardChannel ? ` (${st.boardChannel}, ${st.id})` : ''}. ${st.fix}`)
          else if (st.state === 'none') problem(name, `no Slack mirror yet: start agentd (it asks for one), or run \`${st.command}\``)
          else problem(name, `can't list the Slack mirrors (${st.error}); make one with \`${st.command}\``)
        }
      } else out('  slack: not configured')
      // Memory: recorded from Claude Code's folder to the board, one way.
      if (!s.memory.record) out('  memory: not recorded (memory.record: false)')
      else {
        const info = agentMemoryDir(s, config.home)
        const m = await memoryStatus(team, name, info)
        const from = info.from === 'config' ? 'memory.dir' : info.from === 'settings' ? "Claude Code's autoMemoryDirectory" : "Claude Code's default for the cwd"
        out(`  memory: ${m.dir} (${from})${m.exists ? `: ${m.files} file(s), ${m.skipped} skipped` : ': not there (no memory written yet, or the folder is elsewhere: set memory.dir)'}`)
        out(`  memory on the board (${memoryChannel(name)}): ${m.boardError ? `unknown (${m.boardError})` : `${m.recorded ?? 0} file(s) recorded, last ${m.lastRecordedAt ?? 'never'}`}`)
        if (grants && config.board.kind !== 'dir' && (await channelExists(team, memoryChannel(name))) && !memoryLocked(grants, name))
          problem(name, `${memoryChannel(name)} is open to the team; an agent's memory must be closed to everyone but you. Close it: \`${cli(`grants create --user <your email> --can '${memoryChannel(name)}/=all'`)}\` then \`${cli(`grants create --everyone --can '${memoryChannel(name)}/=none'`)}\`, or delete the channel`)
      }
      // The harness's login.
      const driver = o.driver?.(name) ?? createDriver(s.harnessId, s.harness, silentLogger, { logFile: harnessLogFile(config.home, name) })
      try {
        const state = await driver.checkLogin(AbortSignal.timeout(60_000))
        if (state === 'login_required') problem(name, `the ${s.harnessId} harness is not logged in (see README, "Log in")`)
        else out(`  harness ${s.harnessId}: login ${state}`)
      } catch (e) {
        out(`  harness ${s.harnessId}: login unknown (${errorText(e, 200)})`)
      }
    }
    out('')
    out(problems.length ? `${problems.length} problem(s).` : 'No problems found.')
    return problems.length ? 1 : 0
  } finally {
    if (!o.board) await opened.close().catch(() => {})
  }
}

async function channelExists(team: OpenBoard['team'], path: string): Promise<boolean> {
  try {
    const page = await team.channels({ prefix: path.slice(0, path.indexOf('/') + 1), limit: 50 })
    return page.channels.some((c) => c.path === path)
  } catch {
    return false
  }
}

/** The agent profile's actor, from its boot record in `<agent>/runs` (agentd's own, `agentd-boot`). */
async function agentActor(team: OpenBoard['team'], agent: string): Promise<string | undefined> {
  try {
    return (await team.as(agent).posted('agentd-boot')).by.actor
  } catch {
    return undefined
  }
}

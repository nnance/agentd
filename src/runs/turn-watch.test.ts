import { describe, expect, it } from 'vitest'
import { contextRules, followUpPrompt, pointerPrompt, systemPrompt } from './prompt.ts'
import { TurnWatch } from './runner.ts'

describe('TurnWatch', () => {
  it('a background Bash call, as claude-agent-acp 0.117 reports it (rawInput on tool_call / tool_call_update)', () => {
    const w = new TurnWatch()
    w.see({ sessionUpdate: 'tool_call', toolCallId: 't', title: 'sleep 45', kind: 'execute', status: 'pending', rawInput: {} })
    expect(w.unanswered()).toBeUndefined()
    w.see({ sessionUpdate: 'tool_call_update', toolCallId: 't', rawInput: { command: 'sleep 45', run_in_background: true } })
    expect(w.unanswered()).toBe('background-task')
    w.reset()
    expect(w.unanswered()).toBeUndefined()
  })

  it('assistant text: short narration is not an answer; a written answer is', () => {
    const w = new TurnWatch()
    w.see({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } })
    expect(w.unanswered()).toBeUndefined()
    w.see({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: " I'll reply once it finishes." } })
    expect(w.unanswered()).toBe('unsent-text')
  })
})

describe('what the model is told (FU47)', () => {
  const batch = { thread: '7', channel: 'assistant/chat', items: ['7'], last: '7' }
  it('the system prompt, the context file and the pointer all say: foreground only, reply before the turn ends', () => {
    for (const text of [systemPrompt({ agent: 'a', owner: 'o', timezone: 'UTC', contextFile: 'CLAUDE.md' }), contextRules()]) {
      expect(text).toMatch(/Your own text in this session is seen by no one/)
      expect(text).toMatch(/session ends when your turn ends/)
      expect(text).toMatch(/never `run_in_background`/)
      expect(text).toMatch(/Do not promise a later reply/)
    }
    expect(pointerPrompt(batch)).toMatch(/run commands in the foreground and send your reply with the board tool before you end it/)
  })

  it('the follow-up names the thread and the reason', () => {
    expect(followUpPrompt(batch, 'background-task')).toMatch(/background task\. It stops when this session ends[\s\S]*Thread: #7/)
    expect(followUpPrompt(batch, 'unsent-text')).toMatch(/reached nobody/)
  })
})

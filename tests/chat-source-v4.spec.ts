import { describe, expect, it } from 'vitest'
import type { Context, SessionBinding } from '../src/client/host/contracts.ts'
import { chatSourceOf, legacyConversationOf } from '../src/client/host/chat.ts'
import { transcriptOf } from '../src/client/chat/transcript.ts'

function keyedChat() {
  const messages = [
    {
      key: 'context-9',
      kind: 'context',
      anchorSeq: 9,
      data: {
        kind: 'context',
        seq: 9,
        source: { kind: 'dsh-sidenote' },
        content: [{ type: 'text', text: '<reflow>earlier</reflow>' }],
      },
    },
    {
      key: 'user-10',
      kind: 'user',
      anchorSeq: 10,
      data: {
        kind: 'user',
        seq: 10,
        messageId: 'message-user',
        content: [{ type: 'text', text: 'question' }],
      },
    },
    {
      key: 'assistant-11',
      kind: 'assistant-step',
      anchorSeq: 11,
      data: {
        status: 'settled',
        turn: 1,
        step: 1,
        blocks: [{ kind: 'text', text: 'answer' }],
        finalNode: {
          kind: 'assistant',
          seq: 12,
          messageId: 'message-assistant',
          turn: 1,
          step: 1,
          blocks: [{ kind: 'text', text: 'answer' }],
          time: 1,
        },
      },
    },
    {
      key: 'tool-running-13',
      kind: 'tool-call',
      anchorSeq: 13,
      data: {
        root: {
          phase: 'start',
          callId: 'call-running',
          name: 'Read',
          turn: 1,
          step: 2,
          argsRaw: '{"file_path":"a.ts"}',
          args: {},
          time: 2,
          subCalls: [],
        },
      },
    },
    {
      key: 'tool-done-15',
      kind: 'tool-call',
      anchorSeq: 15,
      data: {
        root: {
          kind: 'tool-result',
          seq: 15,
          callId: 'call-done',
          name: 'Bash',
          call: { name: 'Bash', argsRaw: '{"command":"pwd"}' },
          content: [{ type: 'text', text: '/workspace' }],
          subCalls: [],
        },
      },
    },
    {
      key: 'assistant-running-16',
      kind: 'assistant-step',
      anchorSeq: 16,
      data: {
        status: 'running',
        turn: 2,
        step: 1,
        blocks: [{ kind: 'text', text: 'partial answer' }],
      },
    },
    {
      key: 'turn-error-20',
      kind: 'turn-error',
      anchorSeq: 20,
      data: { kind: 'turn-error', seq: 20, message: 'failed' },
    },
  ]
  const byKey = new Map(messages.map(node => [node.key, node]))
  return {
    order: ['user-10', 'assistant-11', 'tool-running-13', 'tool-done-15', 'assistant-running-16', 'turn-error-20'],
    nodes: {
      get: (key: string) => byKey.get(key),
      values: () => [...byKey.values()],
    },
    timeline: {
      turnOrder: [1, 2],
      turns: new Map([
        [1, { end: { seq: 14, data: { reason: { kind: 'completed' } } } }],
        [2, { end: { seq: 21, data: { reason: { kind: 'aborted' } } } }],
      ]),
    },
    locations: {
      getTurn: (turn: number) => turn === 1 ? ['assistant-11', 'tool-done-15'] : ['assistant-running-16'],
    },
  }
}

describe('0.4 keyed Chat snapshot adapter', () => {
  it('projects keyed nodes, running output and tools into the legacy transcript shape', () => {
    const raw = keyedChat()
    const legacy = legacyConversationOf(raw)!
    expect(legacy).not.toBeNull()
    expect(legacy.nodes.map(node => (node as { kind: string }).kind)).toEqual([
      'context',
      'user',
      'assistant',
      'tool-result',
      'turn-error',
    ])
    expect(legacy.nodes.map(node => (node as { seq: number }).seq)).toEqual([9, 10, 12, 15, 20])
    expect(legacy.nodes.find(node => (node as { kind: string }).kind === 'assistant')).toMatchObject({
      kind: 'assistant',
      seq: 12,
      messageId: 'message-assistant',
      blocks: [{ kind: 'text', text: 'answer' }],
    })
    expect(legacy.partial).toMatchObject({
      turn: 2,
      step: 1,
      blocks: [{ kind: 'text', text: 'partial answer' }],
    })
    expect(legacy.runningCalls).toEqual([
      { callId: 'call-running', name: 'Read', turn: 1, step: 2, argsRaw: '{"file_path":"a.ts"}' },
    ])
    expect(transcriptOf(legacy).map(message => [message.role, message.text])).toEqual([
      ['user', 'question'],
      ['assistant', 'answer'],
      ['tool', '/workspace'],
      ['error', 'failed'],
      ['tool', ''],
      ['assistant', 'partial answer'],
    ])
    // useSyncExternalStore requires a stable snapshot for one host publication.
    expect(legacyConversationOf(raw)).toBe(legacy)
  })

  it('provides the legacy receipt view and keyed reply/turn indexes through chatSourceOf', () => {
    const raw = keyedChat()
    const target = { getSnapshot: () => raw, subscribe: () => () => {} }
    const binding = { session: { getSnapshot: () => ({}) } } as unknown as SessionBinding
    const ctx = {
      get: (name: string) => name === 'uiConversation' ? { binding: () => ({ target: () => target }) } : undefined,
    } as unknown as Context
    const source = chatSourceOf(ctx, binding)!
    expect(source).toBeDefined()
    expect(source.getLegacy()).toBe(source.getLegacy())
    expect(source.getLegacy()?.nodes).toHaveLength(5)
    expect(source.getCompletedReplySeqs?.()).toEqual([12])
    expect(source.getLastTurnEnd?.()).toEqual({ seq: 21, reason: 'aborted' })
  })

  it('keeps old hosts with an explicit legacy slice unchanged', () => {
    const legacy = { sessionId: 'old', nodes: [], running: false }
    expect(legacyConversationOf({ legacy })).toBe(legacy)
    expect(legacyConversationOf({ legacy: null })).toBeNull()
    expect(legacyConversationOf(undefined)).toBeNull()
  })
})

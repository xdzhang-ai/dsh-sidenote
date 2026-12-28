import type { Context, ConversationSnapshot, ObservableSnapshot, SessionBinding, SessionFace, SessionReference, UiConversationLike } from './contracts.ts'

export interface ContextEvent {
  type: string
  seq: number
  data: { inherited?: boolean; turn?: number | null; commandId?: string; sourceCommandId?: string; source?: { kind?: string }; content?: readonly { type: string; text?: string }[]; message?: { content: readonly { type: string; text?: string }[] }; summary?: readonly { type: string; text?: string }[]; shadowedSeqs?: readonly number[] }
  surfaceOp?: 'append' | { op: 'replace'; startSeq: number; endSeq: number }
}
export interface ContextEventWindow { entries: readonly { event: ContextEvent }[]; hasMore?: boolean }
export function contextEventSource(session: SessionFace | undefined): ObservableSnapshot<ContextEventWindow> | undefined {
  return (session as { eventSource?: ObservableSnapshot<ContextEventWindow> } | undefined)?.eventSource
}

/** A standalone /compact transaction can be newer than turn/end. Fork before
 * its opening lock while it is unfinished; the first-send delta can then carry
 * a checkpoint that commits later. Automatic compaction stays in the busy turn. */
export function unfinishedCompactionCut(session: SessionFace | undefined): number | undefined {
  const entries = contextEventSource(session)?.getSnapshot().entries ?? []
  const last = entries.findLast(({ event }) => event.type === 'compaction/start' || event.type === 'compaction/end')?.event
  if (last?.type !== 'compaction/start' || last.data.turn !== null) return undefined
  // Exclude the correlated command row as well; a frozen command/run without
  // command/done would otherwise look permanently pending in inherited history.
  const command = last.data.sourceCommandId === undefined ? undefined : entries.findLast(({ event }) => event.type === 'command/run' && event.data.commandId === last.data.sourceCommandId)?.event
  return (command?.seq ?? last.seq) - 1
}

/** Restore also appends end-seed, but only inherited=true records a fork cut.
 * A saved copy resolves the cut before its original first-send snapshot. */
export function inheritedBoundaryOf(entries: readonly { event: { type: string; seq: number; data?: { inherited?: boolean } } }[], beforeSeq = Infinity): number | undefined {
  const seed = entries.findLast(({ event }) => event.type === 'session/end-seed' && event.data?.inherited === true && event.seq < beforeSeq)
  return seed === undefined ? undefined : seed.event.seq - 1
}

/** The loaded window can lack the inherited marker; undefined means pending. */
export function inheritedBoundarySource(session: SessionFace | undefined): ObservableSnapshot<number | undefined> | undefined {
  const source = contextEventSource(session)
  return source && {
    subscribe: notify => source.subscribe(notify),
    getSnapshot: () => inheritedBoundaryOf(source.getSnapshot().entries),
  }
}

/** Wait for the host's single-page pull before requesting a jump. loadThrough
 * deliberately returns early while loadOlder owns the paging flag. */
async function waitForHistoryPage(session: SessionFace): Promise<void> {
  if (!session.getSnapshot().loadingOlder) return
  await new Promise<void>(resolve => {
    const off = session.subscribe(() => { if (!session.getSnapshot().loadingOlder) { off(); resolve() } })
    if (!session.getSnapshot().loadingOlder) { off(); resolve() }
  })
}

/** Reuse the native contiguous window, but verify coverage: the host swallows
 * page failures and a resolved loadThrough alone does not establish success. */
export async function loadInheritedContext(session: SessionFace | undefined, boundarySeq: number | undefined): Promise<void> {
  if (boundarySeq === undefined) return
  const reader = session as (SessionFace & { open?: () => Promise<void>; loadThrough?: (seq: number) => Promise<void> }) | undefined
  const source = contextEventSource(session)
  if (!reader || !source) throw new Error('上下文尚未就绪，请稍后重试')
  await reader.open?.()
  const target = Math.max(0, boundarySeq)
  while (true) {
    await waitForHistoryPage(reader)
    const before = source.getSnapshot()
    const first = before.entries[0]?.event.seq ?? Infinity
    if (!before.hasMore || first <= target) return
    if (!reader.loadThrough) throw new Error('宿主无法补载上下文')
    await reader.loadThrough(target)
    await waitForHistoryPage(reader)
    const after = source.getSnapshot()
    if (after.hasMore && (after.entries[0]?.event.seq ?? Infinity) >= first) throw new Error('上下文加载未完成，内容已保留，请重新尝试')
  }
}

/** A legacy saved boundary can point into the child's own messages. Locate
 * the last durable seed marker independently of that unverified number. */
export async function loadForkBoundary(session: SessionFace | undefined): Promise<number> {
  await loadInheritedContext(session, Infinity)
  const source = contextEventSource(session)!
  while (true) {
    const boundary = inheritedBoundarySource(session)?.getSnapshot()
    if (boundary !== undefined) return boundary
    const window = source.getSnapshot()
    if (!window.hasMore) throw new Error('未找到侧聊的继承边界')
    await loadInheritedContext(session, (window.entries[0]?.event.seq ?? 1) - 1)
  }
}

type SessionStatusSnapshot = ReadonlyMap<string, { running?: boolean; pendingInteraction?: unknown }>
type SessionStatusSource = ObservableSnapshot<SessionStatusSnapshot>
const sessionStatusSources = new WeakMap<Context, SessionStatusSource>()
const EMPTY_SESSION_STATUS: SessionStatusSnapshot = new Map()

export function registerSessionStatusSource(ctx: Context): void {
  const listeners = new Set<() => void>()
  let legacy: SessionStatusSource | undefined
  let dedicated: SessionStatusSource | undefined
  let current: SessionStatusSource | undefined
  let unsubscribe: (() => void) | undefined
  const notify = () => { for (const listener of [...listeners]) listener() }
  const refresh = () => {
    const next = dedicated ?? legacy
    if (next === current) return
    unsubscribe?.()
    current = next
    unsubscribe = next?.subscribe(notify)
    notify()
  }
  ctx.effect(() => {
    sessionStatusSources.set(ctx, {
      getSnapshot: () => current?.getSnapshot() ?? EMPTY_SESSION_STATUS,
      subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    })
    return () => {
      sessionStatusSources.delete(ctx)
      legacy = dedicated = current = undefined
      unsubscribe?.()
      unsubscribe = undefined
      listeners.clear()
    }
  }, 'dsh-sidenote: session status')
  ctx.inject(['uiSession'], injected => {
    try { legacy = (injected.get('uiSession') as { sessionStatus?: SessionStatusSource } | undefined)?.sessionStatus }
    catch { legacy = undefined }
    refresh()
    return () => { legacy = undefined; refresh() }
  })
  ctx.inject(['uiSession.sessionStatus'], injected => {
    dedicated = injected.get('uiSession.sessionStatus') as SessionStatusSource | undefined
    refresh()
    return () => { dedicated = undefined; refresh() }
  })
}

export function sessionStatusSource(ctx: Context): SessionStatusSource | undefined {
  return sessionStatusSources.get(ctx)
}

type LooseRecord = Record<string, unknown>

/**
 * 0.4 publishes Chat as keyed target nodes without the old `legacy` slice.
 * Callers below still consume the compact transcript shape, so adapt one
 * immutable target snapshot at a time and cache it for useSyncExternalStore.
 */
const legacyConversationCache = new WeakMap<object, ConversationSnapshot>()

function recordOf(value: unknown): LooseRecord | undefined {
  return typeof value === 'object' && value !== null ? value as LooseRecord : undefined
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function legacyConversationFromKeyed(raw: LooseRecord, store: LooseRecord): ConversationSnapshot {
  const getNode = store.get as ((key: string) => unknown) | undefined
  const values = store.values as (() => readonly unknown[]) | undefined
  const rawNodes: LooseRecord[] = []
  const seen = new Set<string>()
  const addNode = (value: unknown): void => {
    const node = recordOf(value)
    if (node === undefined) return
    const key = typeof node.key === 'string' ? node.key : undefined
    if (key !== undefined) {
      if (seen.has(key)) return
      seen.add(key)
    }
    rawNodes.push(node)
  }
  if (values !== undefined) {
    for (const node of values.call(store)) addNode(node)
  }
  // Some lightweight hosts expose only order + get.
  if (Array.isArray(raw.order) && getNode !== undefined) {
    for (const key of raw.order) {
      if (typeof key === 'string') addNode(getNode.call(store, key))
    }
  }

  const nodes: LooseRecord[] = []
  const runningCalls: LooseRecord[] = []
  let runningAssistant: { turn: number; step: number; order: number; blocks: unknown } | undefined
  const pushNode = (node: LooseRecord): void => { nodes.push(node) }

  const addTool = (block: LooseRecord, fallbackSeq: number | undefined): void => {
    const subCalls = Array.isArray(block.subCalls) ? block.subCalls : []
    if (block.kind === 'tool-result') {
      const seq = numberOf(block.seq) ?? fallbackSeq ?? 0
      pushNode({ ...block, kind: 'tool-result', seq })
    } else {
      runningCalls.push({
        callId: block.callId,
        name: block.name,
        turn: block.turn,
        step: block.step,
        argsRaw: typeof block.argsRaw === 'string' ? block.argsRaw : '',
      })
    }
    for (const child of subCalls) {
      const childRecord = recordOf(child)
      if (childRecord !== undefined) addTool(childRecord, fallbackSeq)
    }
  }

  for (const rawNode of rawNodes) {
    const kind = rawNode.kind
    const data = recordOf(rawNode.data)
    const anchorSeq = numberOf(rawNode.anchorSeq)
    switch (kind) {
      case 'user':
      case 'steering':
      case 'context': {
        if (data === undefined) break
        const seq = numberOf(data.seq) ?? anchorSeq
        pushNode({ ...data, kind, ...(seq === undefined ? {} : { seq }) })
        break
      }
      case 'assistant-step': {
        if (data === undefined) break
        if (data.status === 'running') {
          const candidate = {
            turn: numberOf(data.turn) ?? 0,
            step: numberOf(data.step) ?? 0,
            order: anchorSeq ?? 0,
            blocks: data.blocks,
          }
          if (runningAssistant === undefined
            || candidate.turn > runningAssistant.turn
            || (candidate.turn === runningAssistant.turn && candidate.step > runningAssistant.step)
            || (candidate.turn === runningAssistant.turn && candidate.step === runningAssistant.step && candidate.order >= runningAssistant.order)) {
            runningAssistant = candidate
          }
          break
        }
        const finalNode = recordOf(data.finalNode)
        const seq = numberOf(finalNode?.seq) ?? anchorSeq ?? numberOf(data.seq) ?? 0
        const blocks = finalNode?.blocks ?? data.blocks ?? []
        pushNode({
          ...data,
          ...(finalNode ?? {}),
          kind: 'assistant',
          seq,
          blocks,
          ...(finalNode?.interrupted === true || data.status === 'interrupted' ? { interrupted: true } : {}),
        })
        break
      }
      case 'tool-call': {
        const root = data === undefined ? undefined : recordOf(data.root)
        if (root !== undefined) addTool(root, anchorSeq)
        break
      }
      case 'turn-error':
      case 'model-retry':
      case 'turn-max-tokens':
      case 'command': {
        if (data === undefined) break
        const seq = numberOf(data.seq) ?? anchorSeq ?? 0
        pushNode({ ...data, kind, seq })
        break
      }
      case 'compaction': {
        if (data?.kind !== 'compaction') break
        const seq = numberOf(data.seq) ?? anchorSeq
        if (seq !== undefined) pushNode({ ...data, kind: 'compaction', seq })
        break
      }
      default:
        break
    }
  }
  nodes.sort((a, b) => (numberOf(a.seq) ?? 0) - (numberOf(b.seq) ?? 0))

  return {
    sessionId: (typeof raw.sessionId === 'string' ? raw.sessionId : '') as ConversationSnapshot['sessionId'],
    nodes,
    running: raw.running === true,
    ...(runningAssistant === undefined
      ? {}
      : { partial: { turn: runningAssistant.turn, step: runningAssistant.step, blocks: runningAssistant.blocks ?? [] } }),
    ...(runningCalls.length === 0 ? {} : { runningCalls }),
  }
}

/**
 * Read either the pre-0.4 `{ legacy }` Chat slice or the 0.4 keyed Chat
 * snapshot as the compact Conversation shape used by this plugin.
 */
export function legacyConversationOf(state: unknown): ConversationSnapshot | null {
  const raw = recordOf(state)
  if (raw === undefined) return null
  if ('legacy' in raw) return (raw.legacy as ConversationSnapshot | null | undefined) ?? null
  if (Array.isArray(raw.nodes)) return state as ConversationSnapshot
  const store = recordOf(raw.nodes)
  if (store === undefined || typeof store.get !== 'function') return null
  const cached = legacyConversationCache.get(raw)
  if (cached !== undefined) return cached
  const legacy = legacyConversationFromKeyed(raw, store)
  legacyConversationCache.set(raw, legacy)
  return legacy
}

/** Durable conversation content; local submission echoes are never part of this face. */
export interface ChatSource {
  subscribe(fn: () => void): () => void
  getLegacy(): ConversationSnapshot | null
  getLastTurnEnd?(): { seq: number; reason: string } | undefined
  getCompletedReplySeqs?(): readonly number[]
}

export interface ChatReplySnapshot {
  legacy?: ConversationSnapshot
  timeline: { turnOrder: readonly number[]; turns: ReadonlyMap<number, { end?: { data: { reason: { kind: string } } } }> }
  locations: { getTurn(turn: number): readonly string[] }
  nodes: { get(key: string): { kind: string; data: { status?: string; finalNode?: { seq: number }; blocks?: readonly { kind: string; text?: string }[] } } | undefined }
}

export function completedReplySeqsOf(state: ChatReplySnapshot): number[] {
  const result: number[] = []
  for (const turn of state.timeline.turnOrder) {
    if (state.timeline.turns.get(turn)?.end?.data.reason.kind !== 'completed') continue
    for (const key of [...state.locations.getTurn(turn)].reverse()) {
      const node = state.nodes.get(key)
      if (node?.kind !== 'assistant-step') continue
      const data = node.data
      if (data.status === 'settled' && data.finalNode && data.blocks?.some(block => block.kind === 'text' && block.text?.trim()) && !data.blocks.some(block => block.kind === 'tool-call')) result.push(data.finalNode.seq)
      break
    }
  }
  return result
}

export function chatSourceOf(ctx: Context, binding: SessionBinding | undefined): ChatSource | undefined {
  const session = binding?.session
  if (session === undefined) return undefined
  try {
    const ui = ctx.get('uiConversation') as UiConversationLike | undefined
    const target = ui?.binding?.(binding)?.target?.('chat')
    if (typeof target?.getSnapshot === 'function' && typeof target.subscribe === 'function') {
      return {
        subscribe: fn => target.subscribe(fn),
        getLegacy: () => legacyConversationOf(target.getSnapshot()),
        getCompletedReplySeqs: () => {
          const state = target.getSnapshot() as ChatReplySnapshot | undefined
          return state ? completedReplySeqsOf(state) : []
        },
        getLastTurnEnd: () => {
          const state = target.getSnapshot() as { timeline?: { turnOrder: readonly number[]; turns: ReadonlyMap<number, { end?: { seq: number; data: { reason: { kind: string } } } }> } }
          const timeline = state?.timeline
          if (!timeline) return undefined
          for (let index = timeline.turnOrder.length - 1; index >= 0; index--) {
            const end = timeline.turns.get(timeline.turnOrder[index]!)?.end
            if (end) return { seq: end.seq, reason: end.data.reason.kind }
          }
          return undefined
        },
      }
    }
  } catch { /* Older hosts keep durable nodes on Session itself. */ }
  const snap = session.getSnapshot()
  return Array.isArray(snap?.nodes)
    ? { subscribe: fn => session.subscribe(fn), getLegacy: () => session.getSnapshot() }
    : undefined
}

/** Retain the exact target generation on hosts that expose session ownership. */
export function retainSession(ctx: Context, sessionId: string, signal?: AbortSignal): SessionReference | undefined {
  return ctx.sessions.retain?.(sessionId, {
    source: 'dsh-sidenote',
    // 0.3 只计算显式声明的 facet；没有 conversation 就没有节点投影。
    facets: { conversation: true },
    ...(signal === undefined ? {} : { signal }),
  })
}

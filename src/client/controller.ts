/** Browser controller for one session's Timeline projection and branch mutations. */
import type {
  ClientContext,
  ConversationSnapshot,
  ISessions,
  ObservableSnapshot,
  SessionFace,
  SessionId,
  SnapshotStore,
} from '@deepseek-ai/dsh-client-runtime/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import {
  MESSAGE_EDIT_PATH,
  type CascadePolicy,
  type EditableBlockKind,
  type EditableMessageBlock,
  type MessageEditOperation,
  type MessageEditOperationResult,
  type MessageEditTimeline,
  type RetryableTurn,
  type VersionOperation,
  type VersionSummary,
} from '../shared.ts'

/** Reactive controller state shared by the Timeline and header entries. */
export interface MessageEditState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  error: string | null
  pending: VersionOperation | null
  timeline: MessageEditTimeline | null
}

/** Merge a burst of turn completions into one refresh. */
const REFRESH_DELAY_MS = 300

/** Plain business face; the renderer binds the reserved source compartment. */
export interface MessageEditFace {
  hooks: { messageEdit: ObservableSnapshot<MessageEditState> }
  acquire(): () => void
  load(): void
  edit(message: EditableMessageBlock, text: string, cascade: CascadePolicy): Promise<boolean>
  retry(turn: number, cascade: CascadePolicy): Promise<boolean>
  reroll(): Promise<boolean>
  openVersion(sessionId: string): Promise<void>
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} is not an object`)
  }
  return value as Record<string, unknown>
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new TypeError(`${label} is not a string`)
  return value
}

function numberValue(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`${label} is not a number`)
  return value
}

function booleanValue(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new TypeError(`${label} is not a boolean`)
  return value
}

function blockKind(value: unknown): EditableBlockKind {
  if (value !== 'user' && value !== 'assistant.reasoning' && value !== 'assistant.response') {
    throw new TypeError('Invalid message block kind')
  }
  return value
}

function decodeMessage(value: unknown, index: number): EditableMessageBlock {
  const row = objectValue(value, `messages[${String(index)}]`)
  return {
    key: stringValue(row['key'], 'message key'),
    turn: numberValue(row['turn'], 'message turn'),
    eventSeq: numberValue(row['eventSeq'], 'message eventSeq'),
    blockIndex: numberValue(row['blockIndex'], 'message blockIndex'),
    kind: blockKind(row['kind']),
    text: stringValue(row['text'], 'message text'),
    time: numberValue(row['time'], 'message time'),
  }
}

function decodeRetryable(value: unknown, index: number): RetryableTurn {
  const row = objectValue(value, `retryableTurns[${String(index)}]`)
  return {
    turn: numberValue(row['turn'], 'turn'),
    userEventSeq: numberValue(row['userEventSeq'], 'turn userEventSeq'),
    preview: stringValue(row['preview'], 'turn preview'),
    time: numberValue(row['time'], 'turn time'),
  }
}

function optionalOperation(value: unknown): VersionOperation | undefined {
  if (value === undefined) return undefined
  if (value === 'edit' || value === 'reroll' || value === 'retry') return value
  throw new TypeError('Invalid version operation')
}

function decodeVersion(value: unknown, index: number): VersionSummary {
  const row = objectValue(value, `versions[${String(index)}]`)
  const operation = optionalOperation(row['operation'])
  const cascade = row['cascade']
  if (cascade !== undefined && cascade !== 'truncate' && cascade !== 'preserve') {
    throw new TypeError('Invalid version cascade')
  }
  const kind = row['blockKind'] === undefined ? undefined : blockKind(row['blockKind'])
  return {
    sessionId: stringValue(row['sessionId'], 'version sessionId'),
    ...row['parentSessionId'] === undefined
      ? {}
      : { parentSessionId: stringValue(row['parentSessionId'], 'version parentSessionId') },
    ...row['effectId'] === undefined
      ? {}
      : { effectId: stringValue(row['effectId'], 'version effectId') },
    ...row['inverseSessionId'] === undefined
      ? {}
      : { inverseSessionId: stringValue(row['inverseSessionId'], 'version inverseSessionId') },
    createdAt: numberValue(row['createdAt'], 'version createdAt'),
    depth: numberValue(row['depth'], 'version depth'),
    current: booleanValue(row['current'], 'version current'),
    onCurrentEffectPath: booleanValue(row['onCurrentEffectPath'], 'version onCurrentEffectPath'),
    ...operation === undefined ? {} : { operation },
    ...cascade === undefined ? {} : { cascade },
    ...row['targetTurn'] === undefined ? {} : { targetTurn: numberValue(row['targetTurn'], 'version targetTurn') },
    ...kind === undefined ? {} : { blockKind: kind },
    ...row['before'] === undefined ? {} : { before: stringValue(row['before'], 'version before') },
    ...row['after'] === undefined ? {} : { after: stringValue(row['after'], 'version after') },
  }
}

function arrayValue(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} is not an array`)
  return value
}

function stringArray(value: unknown, label: string): string[] {
  return arrayValue(value, label).map((item, index) => stringValue(item, `${label}[${String(index)}]`))
}

function decodeTimeline(value: unknown): MessageEditTimeline {
  const data = objectValue(value, 'Timeline response')
  return {
    sessionId: stringValue(data['sessionId'], 'Timeline sessionId'),
    messages: arrayValue(data['messages'], 'Timeline messages').map(decodeMessage),
    retryableTurns: arrayValue(data['retryableTurns'], 'Timeline retryableTurns').map(decodeRetryable),
    versions: arrayValue(data['versions'], 'Timeline versions').map(decodeVersion),
    undoStack: stringArray(data['undoStack'], 'Timeline undoStack'),
    redoSessionIds: stringArray(data['redoSessionIds'], 'Timeline redoSessionIds'),
  }
}

function decodeOperationResult(value: unknown): MessageEditOperationResult {
  const data = objectValue(value, 'operation response')
  return {
    sessionId: stringValue(data['sessionId'], 'operation sessionId'),
    queuedTurns: numberValue(data['queuedTurns'], 'operation queuedTurns'),
  }
}

async function responseValue(response: Response): Promise<unknown> {
  const value = await response.json() as unknown
  if (response.ok) return value
  const error = objectValue(value, 'error response')['error']
  throw new Error(typeof error === 'string' ? error : `Request failed: HTTP ${String(response.status)}`)
}

function conversationRevision(snapshot: ConversationSnapshot): string {
  return [
    snapshot.openState,
    snapshot.removed,
    snapshot.hasMore,
    snapshot.running,
    snapshot.blank,
    snapshot.awaitingFirstTurn,
    snapshot.promptAttempted,
    snapshot.lastAgentError ?? '',
  ].join('|')
}

let mainViewReference: { sessionId: SessionId; release(): void } | undefined
function releaseMainView(): void {
  const reference = mainViewReference
  mainViewReference = undefined
  reference?.release()
}

/** One stable controller is shared by all entries mounted for the same session. */
export class MessageEditController {
  readonly store: SnapshotStore<MessageEditState> = createSnapshotStore<MessageEditState>({
    status: 'idle',
    error: null,
    pending: null,
    timeline: null,
  })

  readonly face: MessageEditFace
  private generation = 0
  private readonly ctx: ClientContext
  private readonly sessions: ISessions
  private sessionSource: SessionFace | undefined
  private sessionSourceDispose: (() => void) | undefined
  private sessionRevision: string | undefined
  private rebindTimer: ReturnType<typeof setTimeout> | undefined
  private refreshScheduled = false
  private refreshTimer: ReturnType<typeof setTimeout> | undefined
  private observing = false
  private readonly navigationWaits = new Set<() => void>()
  private disposeObservation: (() => Promise<void>) | undefined = undefined
  private inflight: Promise<void> | null = null
  private rerunAfter = false
  private abort: AbortController | null = null
  private disposed = false
  private users = 0

  constructor(
    ctx: ClientContext,
    private readonly sessionId: SessionId,
  ) {
    this.ctx = ctx
    this.sessions = ctx.get('sessions') as unknown as ISessions
    this.face = {
      hooks: { messageEdit: this.store },
      acquire: () => {
        this.users += 1
        if (this.users === 1 && this.disposed) this.revive()
        return () => this.release()
      },
      load: () => { void this.load() },
      edit: (message, text, cascade) => this.mutate({
        action: 'edit',
        sessionId: this.sessionId,
        eventSeq: message.eventSeq,
        blockIndex: message.blockIndex,
        text,
        cascade,
      }),
      retry: (turn, cascade) => this.mutate({
        action: 'retry',
        sessionId: this.sessionId,
        turn,
        cascade,
      }),
      reroll: () => this.mutate({ action: 'reroll', sessionId: this.sessionId }),
      openVersion: sessionId => this.openWhenListed(sessionId as SessionId),
    }
    this.observe()
  }

  private observe(): void {
    this.disposeObservation = this.ctx.effect(
      () => this.observeDependencies(),
      `message-edit: observe ${this.sessionId}`,
    )
  }

  private release(): void {
    this.users -= 1
    if (this.users <= 0) this.dispose()
  }

  /** Tear subscriptions down once no mounted entry uses this controller. */
  private dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.generation += 1
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = undefined
      this.refreshScheduled = false
    }
    if (this.rebindTimer !== undefined) {
      clearTimeout(this.rebindTimer)
      this.rebindTimer = undefined
    }
    this.abort?.abort()
    this.abort = null
    void this.disposeObservation?.()
    this.disposeObservation = undefined
  }

  /** Re-observe after a transient zero; the retained store keeps old data
   * until the immediate refetch below commits. */
  private revive(): void {
    this.disposed = false
    this.observe()
    this.refresh()
  }

  /** Bind to replaceable value sources instead of retaining a Session object. */
  private observeDependencies(): () => void {
    this.observing = true
    this.bindSessionSource()
    return () => {
      this.observing = false
      this.generation += 1
      if (this.rebindTimer !== undefined) {
        clearTimeout(this.rebindTimer)
        this.rebindTimer = undefined
      }
      this.sessionSourceDispose?.()
      this.sessionSourceDispose = undefined
      this.sessionSource = undefined
      this.sessionRevision = undefined
      for (const cancel of [...this.navigationWaits]) cancel()
    }
  }

  private bindSessionSource(): boolean {
    const source = this.sessions.binding(this.sessionId)?.session
    if (source === this.sessionSource) return false
    this.sessionSourceDispose?.()
    this.sessionSource = source
    this.sessionRevision = source === undefined ? undefined : conversationRevision(source.getSnapshot())
    this.sessionSourceDispose = source?.subscribe(() => {
      if (this.sessionSource !== source) return
      this.bindSessionSource()
      const revision = conversationRevision(source.getSnapshot())
      if (revision === this.sessionRevision) return
      this.sessionRevision = revision
      this.invalidate()
    })
    if (source === undefined && this.observing && this.rebindTimer === undefined) {
      this.rebindTimer = setTimeout(() => {
        this.rebindTimer = undefined
        if (this.observing && !this.disposed) this.bindSessionSource()
      }, 500)
    }
    return true
  }

  private invalidate(): void {
    if (!this.observing || this.store.getSnapshot().status === 'idle' || this.refreshScheduled) return
    this.refreshScheduled = true
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined
      this.refreshScheduled = false
      if (this.observing && this.store.getSnapshot().status !== 'idle') this.refresh()
    }, REFRESH_DELAY_MS)
  }

  /** Invalidation-driven refetch: one in-flight request absorbs the demand
   * and commits a single rerun once it settles. */
  private refresh(): void {
    if (this.disposed) return
    if (this.inflight !== null) {
      this.rerunAfter = true
      return
    }
    void this.load()
  }

  /** Refetch the full value-level projection; concurrent callers share one
   * request, and an invalidation during flight schedules exactly one rerun. */
  async load(): Promise<void> {
    if (this.disposed) return
    if (this.inflight !== null) return this.inflight
    this.bindSessionSource()
    const generation = ++this.generation
    this.abort?.abort()
    const abort = new AbortController()
    this.abort = abort
    this.store.update((state) => {
      state.status = 'loading'
      state.error = null
    })
    const run = this.performLoad(generation, abort)
    this.inflight = run
    try {
      await run
    } finally {
      if (this.inflight === run) this.inflight = null
      if (this.rerunAfter && !this.disposed) {
        this.rerunAfter = false
        void this.load()
      }
    }
  }

  private async performLoad(generation: number, abort: AbortController): Promise<void> {
    try {
      const response = await fetch(`${MESSAGE_EDIT_PATH}?sessionId=${encodeURIComponent(this.sessionId)}`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        cache: 'no-store',
        signal: abort.signal,
      })
      const timeline = decodeTimeline(await responseValue(response))
      if (generation !== this.generation) return
      this.store.update((state) => {
        state.status = 'ready'
        state.error = null
        state.timeline = timeline
      })
    } catch (error) {
      if (generation !== this.generation) return
      this.store.update((state) => {
        state.status = 'error'
        state.error = messageOf(error)
      })
    }
  }

  /** Refresh only controllers whose projection has already been requested. */
  refreshIfLoaded(): void {
    if (this.disposed || this.store.getSnapshot().status === 'idle') return
    this.refresh()
  }

  private async mutate(operation: MessageEditOperation): Promise<boolean> {
    const current = this.store.getSnapshot()
    if (current.pending !== null || current.status !== 'ready') return false
    this.store.update((state) => {
      state.pending = operation.action
      state.error = null
    })
    try {
      const response = await fetch(MESSAGE_EDIT_PATH, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify(operation),
      })
      const result = decodeOperationResult(await responseValue(response))
      if (this.disposed) return true
      this.store.update((state) => { state.pending = null })
      await this.openWhenListed(result.sessionId as SessionId)
      return true
    } catch (error) {
      if (this.disposed) return false
      this.store.update((state) => {
        state.pending = null
        state.error = messageOf(error)
      })
      return false
    }
  }

  /** The Host publishes the child before the POST resolves; open it directly. */
  private openWhenListed(sessionId: SessionId): Promise<void> {
    this.openMain(sessionId)
    return Promise.resolve()
  }

  private openMain(sessionId: SessionId): void {
    if (this.disposed) return
    const workspace = this.ctx.get('uiWorkspace') as { openSession?: (target: SessionId) => void } | undefined
    if (typeof workspace?.openSession === 'function') {
      releaseMainView()
      workspace.openSession(sessionId)
      return
    }
    const sessions = this.sessions as unknown as {
      open?: (id: SessionId) => void
      retain?: (id: SessionId, options: { source: string }) => { sessionId: SessionId; release(): void }
    }
    if (typeof sessions.open === 'function') {
      sessions.open(sessionId)
      return
    }
    if (mainViewReference?.sessionId === sessionId) return
    let reference: { sessionId: SessionId; release(): void } | undefined
    try {
      reference = sessions.retain?.(sessionId, { source: 'controllerOperation' })
    } catch {
      return
    }
    if (reference === undefined) return
    const previous = mainViewReference
    mainViewReference = reference
    previous?.release()
    this.ctx.layout?.selectPanel(null)
  }
}

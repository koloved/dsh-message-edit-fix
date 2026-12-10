# DSH Message Edit

[![npm version](https://img.shields.io/npm/v/dsh-message-edit)](https://www.npmjs.com/package/dsh-message-edit)
[![npm downloads](https://img.shields.io/npm/dm/dsh-message-edit)](https://www.npmjs.com/package/dsh-message-edit)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

`dsh-message-edit` ([npm](https://www.npmjs.com/package/dsh-message-edit) · [GitHub](https://github.com/onup-1/dsh-message-edit)) adds event-sourced "message editing and regeneration" to DeepSeek Harness conversations. The plugin never rewrites history events and never touches DSH engine internals: every edit, reroll, or retry branches a new session version from the boundary before the target turn, and the original session is always kept and can be switched back to at any time.

```bash
dsh plugin --profile web add dsh-message-edit
```

## Features

- **Edit messages**: edit settled user text, `assistant.reasoning` thinking blocks, and `assistant.response` reply text.
- **Reroll**: branch from before the turn of the last settled assistant reply and regenerate from the original user input.
- **Retry any turn**: pick any historical turn in the Timeline and re-execute it.
- **Cascade policies**:
  - `truncate` (default): re-execute only the target input and drop everything after that point.
  - `preserve`: keep the later user inputs and re-execute them in order on the new branch; assistant output and tool chains are all regenerated.
- **Version switching**: `←` in the session header undoes the current atomic effect, `→` re-applies the latest direct child effect; the Timeline shows the full known branch tree, operation times, before/after content, and the current version.
- **Timeline tab**: registered on `conversation.view`, `order: 15`, between Trajectory (10) and Prompt Studio (20).

## Design

### Time composability

The plugin treats a **complete turn** as the atomic effect. A target turn's `turn/start`, model requests, tool calls, tool results, and `turn/end` are never copied piecewise and stitched back together; a new version branches from the closed boundary before that turn:

1. User-message edit, reroll, and retry: roll back the whole target turn, then hand the target user input to the Agent as a new turn.
2. Assistant-block edit: roll back the whole target turn and build one new complete closed turn from the original user input plus the edited assistant content; the original tool chain does not enter the new version. With `preserve`, later user inputs are then handed to the Agent in order, producing new complete tool chains.
3. Every version appends one indivisible `message-edit/version` effect pair: `effect` records the forward effect, `inverse` records the restore target. Parent version chains automatically export composed inverses; restoring is not deleting events but switching along the inverse chain to a version that still exists.
4. Message-history transforms do not commute with each other, so undo follows LIFO: one atomic effect is undone at a time and earlier effects are kept; every successor branch is always kept and can be re-applied from the parent version.

### Branching and Agent wiring

The old implementation staged branches in a short-lived Session, persisted it, removed the live Session, and then rebuilt the Agent with `agents.resume()`. That had two separated lifecycle boundaries: the staged log could be persisted while the Agent still failed to create. The current implementation uses only the `seed + meta` transaction seam already public on `AgentRegistry.create()`:

1. Inside the source Agent's `runMaintenance()`, take an immutable seed from the closed boundary; an empty seed before the first turn.
2. Add the version effect pair and any manual assistant turn to the seed with a local equivalent of the pure event constructors, then call `ctx.agents.create({ seed, meta })`. The Session validates the complete seed once before the Agent is constructed; any failure is undone by the AgentFactory's structural inverse, so external observers never see a half-made Session and the Agent's turn count initializes from the complete history.
3. After publication, call `ctx.sessions.flush()` to establish a durability barrier before the HTTP operation succeeds.
4. Workspace attachment and child Agent lifecycle each return an atomic inverse; on failure the operations are composed back in reverse order. The user input that needs re-execution is then queued through `child.agent.followup()`.

This path never touches `ReactLoopAgent`, AgentLoop private methods, or the apiproxy's narrowed fork RPC; the branch seed is still validated by the same Session public event contract.

### Space composability

- The Host depends only on the public `sessions`, `agents`, `sessionPersistence`, `sessionQuery`, `workspaceRegistry`, and `webServer` services.
- The Browser composes only through the `slots`, `conversation`, `connection`, and runtime `sessions` services.
- The Timeline and the header controls share one value-level Snapshot source keyed by `sessionId`; the controller reactively subscribes to the current Session's closed-turn values and to lineage values in the Session list, rebinds when Session identity is replaced, and never caches old Session objects.
- New-version navigation waits until the runtime Session list publishes the corresponding ID before calling `ctx.sessions.open()`; availability changes drive navigation directly.

## Data model

Each plugin version carries one `message-edit/version` event in its own non-inherited suffix:

```ts
interface MessageEditVersionEvent {
  schemaVersion: 2
  effect: {
    id: string
    operation: 'edit' | 'reroll' | 'retry'
    cascade: 'truncate' | 'preserve'
    targetTurn: number
    targetEventSeq: number
    targetBlockIndex?: number
    blockKind?: 'user' | 'assistant.reasoning' | 'assistant.response'
    before?: string
    after?: string
  }
  inverse: {
    kind: 'restore-version'
    sessionId: string
  }
}
```

The session header's `parentSession` forms the version tree and must agree with the event's `inverse.sessionId`; `seedLength` distinguishes a version's own metadata from same-named events inherited from ancestors. The Timeline builds a complete value-level projection with `ctx.sessionQuery.traceSession()` and `readSession()`, and derives `undoStack` and direct `redoSessionIds` from the atomic inverse chain. Old flat events remain readable and are normalized to the same effect pair during projection.

## UI

- `conversation.view`
  - `id: message-edit-timeline`
  - `order: 15`
  - `label: Timeline`
- `conversation.session.header.actions`
  - `id: message-edit-controls`
  - undo of the direct parent effect, re-apply of the direct child effect, effect-chain count, regeneration of the last reply

Components use CSS Modules and `--dsw-*` semantic tokens and pull in no UI library. All product copy is English; code comments are English.

## Build

```bash
npm install
npm run build
```

The build is based on the npm-published `@deepseek-ai/*@0.1.0-rc.6` types and a local toolchain (typescript, tsdown, lightningcss) and no longer depends on the dsh source tree. The build produces:

- `index.mjs`: the Host plugin
- `client.js`: the Browser plugin
- `client.js.map`: the Browser source map

## Install

```bash
dsh plugin --profile web add dsh-message-edit
```

Or for local development:

```bash
dsh plugin --profile web add -w link:/path/to/dsh-message-edit
```

`dsh plugin` is a pnpm forwarder: after `add` it recognizes the `dsh.bundle` declaration and folds the plugin into the profile's `dsh.profile.bundles`; restarting dsh applies it. For local development prefer `link:` (a symlink): rebuild after source changes and restart to update.

## HTTP interface

- `GET /message-edit?sessionId=<id>`: read editable messages, retryable turns, and the complete version tree.
- `POST /message-edit`: execute `edit`, `reroll`, or `retry` and return the published new Session ID.

## Scope boundaries

- Session events are never rewritten in place; history is append-only and deep-frozen.
- Workspace files, command side effects, and existing artifacts are not restored or modified in tandem.
- The DSH engine, apiproxy, and official UI packages are not modified.
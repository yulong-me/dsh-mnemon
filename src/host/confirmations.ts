import { AsyncLocalStorage } from 'node:async_hooks'
import { basename, resolve } from 'node:path'
import type { ConfirmationKind, ConfirmationRequest, ConfirmationSnapshot } from '../confirmation-contract.ts'
import type { MemoryCapability, MemoryOperationScope } from '../core/contracts/index.ts'
import type { DocumentView } from 'dsh-mnemon-source-documents/contracts'
import type { MemoryListView, MemorySpaceCatalog } from 'dsh-mnemon-source-memory-spaces/contracts'
import type { RuntimeMemoryEntry } from 'dsh-mnemon-source-runtime/contracts'
import type { HostAgent, ToolDefinition, ToolExecution } from './dsh.ts'
import type { MnemonLifecycle } from './lifecycle.ts'
import type { LiveMnemonRuntime, MnemonRuntimeGraph } from './runtime.ts'
import { assertParticipation } from './access.ts'
import { memoryTool } from './memory-tools.ts'
import { mutationResultCommitted } from './receipts.ts'
import { isWorkspaceStorageScope, isDefaultSourceInstance } from './protocol.ts'
import { generationSourceIndex, viewDispatchLookup, type SourceSession } from './source-session.ts'
import { assertAgentMemoryIncluded } from './workspace-exclusion.ts'
import { ConfirmationStore, type StoredConfirmation } from './confirmation-store.ts'
import { evidenceFor, explicitlyRequested, lastUserEvidence } from './confirmation-evidence.ts'

type Fields = Record<string, unknown>
type Lane = 'native' | 'project' | 'all'
type Entry = RuntimeMemoryEntry & { lane: Lane }
const CARD_TOOLS = new Set(['mnemon_runtime_memory', 'mnemon_remember', 'mnemon_forget', 'mnemon_view_action', 'mnemon_document_manage', 'mnemon_document_create'])
const INSTRUCTIONS = ' A response with status=pending is a local draft awaiting a human decision. Do not report it as saved, use it as memory or retry it. For a direct request to remember, keep the user’s exact words after the command. For other durable preferences, propose one concise entry with runtime mutate. Use target=user for all projects or target=memory for this project.'
const CHANGED = '原记忆或存储位置已变化，请重新核对后再操作。'

function fields(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('无效的记忆操作。')
  return value as Fields
}
function required(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('缺少记忆正文或目标。')
  return value.trim()
}
function pick(input: Fields, keys: string[]) {
  return Object.fromEntries(keys.filter(key => input[key] !== undefined).map(key => [key, input[key]]))
}
function currentEntry(entries: Entry[], target: unknown, oldText: string) {
  const candidates = entries.filter(entry => entry.target === target && entry.content.includes(oldText))
  const exact = candidates.filter(entry => entry.content === oldText)
  const matches = exact.length > 0 ? exact : candidates
  if (matches.length !== 1) throw new Error('无法唯一定位原记忆，请核对原文。')
  return matches[0]!
}
function nativeShared(graph: MnemonRuntimeGraph, target: unknown) {
  return !isWorkspaceStorageScope(graph.config.storageScope) || target === 'user' && graph.config.runtimeUserScope === 'global'
}
function laneFor(graph: MnemonRuntimeGraph, target: unknown, workspace: string | null): Lane {
  if (nativeShared(graph, target)) return workspace ? 'project' : 'native'
  return workspace ? 'native' : 'all'
}
async function insight(source: SourceSession, bodyId: string, id: string, signal: AbortSignal) {
  const { items } = await source.read<MemoryListView>('list', { memoryBodyIds: [bodyId], limit: 1000 }, signal)
  const matches = items.filter(item => item.id === id && (!item.memoryBodyId || item.memoryBodyId === bodyId))
  if (matches.length !== 1) throw new Error('无法核对这条长期记忆，未执行删除。')
  return required(matches[0]!.content)
}

export class MemoryConfirmations {
  private readonly reviews = new Map<string, HostAgent>()
  private readonly manual = new AsyncLocalStorage<{ content: string; used: boolean }>()
  private readonly accepted = new WeakMap<HostAgent, Set<string>>()

  constructor(private readonly runtime: LiveMnemonRuntime, private readonly store = new ConfirmationStore()) {}

  // A detached idle review has no session.header.parentSession. Bind its actual
  // owner on the trusted host, never from a model-supplied session id.
  bindReview(sessionId: string, parent: HostAgent) {
    this.reviews.set(sessionId, parent)
    return () => { this.reviews.delete(sessionId) }
  }
  withManualAddition<T>(content: string, run: () => Promise<T>) {
    return this.manual.run({ content: content.trim(), used: false }, run)
  }
  wrap(tool: ToolDefinition): ToolDefinition {
    if (!CARD_TOOLS.has(tool.name)) return tool
    return {
      ...tool, description: tool.description + INSTRUCTIONS,
      execute: (args, exec) => {
        // Keep the original tool's synchronous read-only guard, even for calls without a session.
        if (!this.runtime.config.writeEnabled) throw new Error('dsh-mnemon is configured read-only (writeEnabled: false)')
        return this.intercept(tool, args, exec)
      },
      presentResult: () => ({ card: 'generic', title: '记忆处理结果' }),
    }
  }

  private async intercept(tool: ToolDefinition, args: never, exec: ToolExecution) {
    exec.signal.throwIfAborted()
    const agent = exec.agent
    if (!agent) throw new Error('记忆操作需要 DSH 会话。')
    assertAgentMemoryIncluded(this.runtime, agent)
    const graph = this.runtime.forAgent(agent)
    const turn = graph.composableTurns.activeTurn(agent.id)
    if (!turn || !this.runtime.config.writeEnabled || !graph.config.writeEnabled) throw new Error('当前会话没有可用的记忆写入权限。')
    const raw = fields(args)
    const generic = tool.name === 'mnemon_view_action'
    const lookup = viewDispatchLookup(turn.view)
    const offer = generic ? lookup.offerById(required(raw.offerId)) : undefined
    const info = memoryTool(tool.name)
    const sourceInstance = generic
      ? generationSourceIndex(graph.memoryComposition.generation(turn.view.runtimeGeneration)!).byKey.get(offer?.sourceInstanceKey ?? '')
      : await graph.source(info!.sourceTypeId!, turn.scope).forTurn(turn).identity()
    const offered = generic ? offer : lookup.offer(sourceInstance!.sourceInstanceKey, info!.operation!)
    if (!sourceInstance || !offered || offered.authority !== undefined) throw new Error('该操作不在当前会话允许的记忆写入范围内。')
    const { sourceTypeId, sourceInstanceKey } = sourceInstance
    assertParticipation(graph.config, sourceTypeId, offered.capability, 'automatic')
    const operation = offered.sourceActionId
    const input = generic ? fields(raw.input) : raw
    // Infrastructure operations have their own authority and are never replayed
    // via this queue. Unknown data mutations must not bypass the review gate.
    if (sourceTypeId === 'memory-spaces' && (operation === 'manage-spaces' || operation === 'link')) {
      return tool.execute(args, exec)
    }
    const source = graph.source(sourceTypeId, turn.scope).forInstance(sourceInstanceKey).forTurn(turn)
    const owner = this.reviews.get(agent.id) ?? this.runtime.confirmationOwner(agent)
    const message = lastUserEvidence(owner.session)
    const sessionId = owner.id
    const workspace = turn.scope.workspaceId ? resolve(turn.scope.workspaceId) : null
    let workspaceId = workspace
    let kind: ConfirmationKind = 'add'
    let body = ''
    let previous: string | undefined
    let data: Fields
    let lane: Lane | undefined
    let scopeLocked = false
    if (sourceTypeId === 'runtime' && operation === 'mutate') {
      if (!['memory', 'user'].includes(String(input.target))) throw new Error('记忆目标无效。')
      data = pick(input, ['action', 'target', 'importance', 'branches'])
      if (input.action === 'add') {
        body = required(input.content)
        if (input.target === 'user') workspaceId = null
      } else if (input.action === 'replace' || input.action === 'remove') {
        kind = input.action === 'remove' ? 'delete' : 'replace'
        const snap = await source.read<{ entries: Entry[] }>('confirmation-snapshot', null, exec.signal)
        const old = currentEntry(snap.entries, input.target, required(input.oldText ?? input.old_text))
        previous = old.content
        body = kind === 'delete' ? previous : required(input.content)
        lane = old.lane
        workspaceId = lane === 'all' || lane === 'native' && nativeShared(graph, input.target) ? null : workspace
        data.oldText = previous
        if (input.target === 'memory') data.matchBranches = old.branches ?? []
        // A text correction must not silently widen or change branch scope.
        delete data.branches
        scopeLocked = true
      } else throw new Error('不支持这项记忆操作。')
    } else if (sourceTypeId === 'memory-spaces' && ['remember', 'forget'].includes(operation)) {
      const grant = turn.view.readGrants.find(g => g.sourceInstanceKey === sourceInstanceKey && g.schema === 'dsh-mnemon.memory-spaces/v1')
      if (!grant) throw new Error('当前会话没有该记忆空间的授权。')
      const ids = fields(grant.value).memoryBodyIds
      if (!Array.isArray(ids)) throw new Error('记忆空间范围无效。')
      const memoryBodyId = required(input.memoryBodyId ?? (ids.length === 1 ? ids[0] : undefined))
      if (!ids.includes(memoryBodyId)) throw new Error('该记忆空间不在当前会话范围内。')
      data = { memoryBodyId }
      if (operation === 'remember') {
        body = required(input.content)
        Object.assign(data, pick(input, ['category', 'importance', 'tags', 'entities']))
      } else {
        kind = 'delete'
        data.id = required(input.id)
        body = previous = await insight(source, memoryBodyId, String(data.id), exec.signal)
      }
      workspaceId = graph.config.memorySpacesScope === 'global' || !isWorkspaceStorageScope(graph.config.storageScope) ? null : workspace
      scopeLocked = true
    } else if (sourceTypeId === 'documents' && (operation === 'create' || operation === 'manage')) {
      const action = operation === 'create' ? 'create' : input.action
      if (action !== 'create' && action !== 'update') throw new Error('归档或删除项目档案请在 Mnemon 档案页单独操作。')
      data = { action, ...pick(input, ['title', 'description', 'sourcePaths']) }
      if (action === 'update') {
        const id = required(input.id)
        const old = await source.read<DocumentView>('document', { id }, exec.signal)
        if (!old || old.status !== 'active') throw new Error(CHANGED)
        data.id = id
        data.revision = old.revision
        previous = old.content
        kind = 'replace'
      }
      body = required(input.content)
      workspaceId = workspace // DocumentManager always partitions by project, even under a shared dataDir.
      scopeLocked = true
    } else {
      throw new Error('该数据源不支持逐条记忆确认，已阻止自动写入。')
    }
    if (!isDefaultSourceInstance(sourceInstanceKey, sourceTypeId)) throw new Error('自定义数据源须在对应管理页确认写入。')
    const manual = this.manual.getStore()
    const clicked = manual && !manual.used && manual.content === body
    const trusted = owner === agent && agent.session.header?.origin !== 'subagent' && !this.reviews.has(agent.id)
      && explicitlyRequested(message, body) && !this.accepted.get(agent)?.has(message!.id)
    if (kind === 'add' && sourceTypeId !== 'documents' && (trusted || clicked)) {
      if (clicked) manual.used = true
      if (trusted) {
        const seen = this.accepted.get(agent) ?? new Set<string>()
        seen.add(message!.id)
        this.accepted.set(agent, seen)
      }
      if (sourceTypeId === 'memory-spaces' && !generic && agent.session.header?.origin !== 'subagent') {
        const receipt = await source.action('remember', { ...data, content: body, source: 'user' }, grant => grant.authority === undefined && this.runtime.config.writeEnabled, exec.signal)
        return { ...fields(receipt.details), memoryReceipt: { status: receipt.status, completion: receipt.completion, committedAt: receipt.committedAt } }
      }
      return tool.execute(args, exec)
    }
    exec.signal.throwIfAborted()
    const card = await this.store.propose({
      body, kind, workspaceId, scopeLocked, ...(previous === undefined ? {} : { previous }),
      inferred: !message || !message.text.includes(body),
      evidence: [evidenceFor(owner, message)],
      target: { sourceTypeId, sourceInstanceKey, operation, input: data, sessionId, originWorkspaceId: workspace,
        directory: graph.directory, storage: graph.config.storageScope, ...(lane ? { lane } : {}) },
    })
    return { status: 'pending', action: 'candidate', committed: false, draftId: card.id,
      summary: '仅存本机草稿，尚未写入记忆。请等待用户逐条确认，不要重试。' }
  }


  async handle(payload: unknown, sessionId: string | undefined, lifecycle: MnemonLifecycle | undefined, signal: AbortSignal): Promise<ConfirmationSnapshot> {
    signal.throwIfAborted()
    const request = fields(payload) as unknown as ConfirmationRequest
    const workspaces = this.runtime.confirmationWorkspaces().map(item => ({ id: resolve(item.path), name: item.title || basename(item.path) }))
    let outcome: { savedTo?: string } = {}
    if (request.action !== 'list') {
      if (typeof request.id !== 'string' || !Number.isSafeInteger(request.version)) throw new Error('无效的卡片版本。')
      if (request.action === 'scope' && request.workspaceId !== null && !workspaces.some(item => item.id === request.workspaceId)) {
        throw new Error('该项目已不可用，请刷新后重新选择。')
      }
      outcome = await this.store.change(request, {
        rewrite: async (card, comment) => {
          if (!lifecycle) throw new Error('当前没有可用的改稿模型。')
          return lifecycle.rewriteConfirmation(sessionId, card.body, comment, signal)
        },
        commit: (card, body) => this.commit(card, body, signal),
      })
    }
    return { cards: await this.store.list(), workspaces, ...outcome }
  }

  private route(path: string | null, sessionId: string) {
    if (path && this.runtime.workspaceParticipation(path).excluded) throw new Error('此项目已停用记忆。')
    const registered = path ? this.runtime.confirmationWorkspaces().find(item => resolve(item.path) === path) : undefined
    const route = this.runtime.route(registered ? { workspaceId: registered.id } : { sessionId })
    if (route.participation.excluded) throw new Error('此项目已停用记忆。')
    if (path && !registered && isWorkspaceStorageScope(route.graph.config.storageScope) && resolve(route.graph.workspaceRoot ?? '') !== path) {
      throw new Error('原项目已不可用，未保存到其他项目。')
    }
    return route.graph
  }

  private async commit(card: StoredConfirmation, body: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    const target = card.target
    const type = required(target.sourceTypeId)
    const key = required(target.sourceInstanceKey)
    const session = required(target.sessionId)
    const original = target.originWorkspaceId === null ? null : required(target.originWorkspaceId)
    const origin = this.route(original, session)
    if (origin.directory !== target.directory || origin.config.storageScope !== target.storage || !isDefaultSourceInstance(key, type)) throw new Error(CHANGED)
    if (card.workspaceId && card.workspaceId !== original && !this.runtime.confirmationWorkspaces().some(w => resolve(w.path) === card.workspaceId)) {
      throw new Error('目标项目已不可用，未保存。')
    }
    const graph = card.workspaceId ? this.route(card.workspaceId, session) : origin
    if (!graph.config.writeEnabled || !this.runtime.config.writeEnabled) throw new Error('记忆库处于只读状态，改动已保留。')
    const capability: MemoryCapability = type === 'memory-spaces' && card.kind === 'delete' ? 'forget' : 'write'
    assertParticipation(graph.config, type, capability, 'manual')
    const scope: MemoryOperationScope = { storage: graph.config.storageScope,
      ...(card.workspaceId === null ? {} : { workspaceId: card.workspaceId }) }
    const source = graph.source(type, scope).forInstance(key)
    const data = fields(target.input)
    let result: unknown
    if (type === 'runtime') {
      const lane = laneFor(graph, data.target, card.workspaceId)
      if (card.kind !== 'add' && target.lane !== lane) throw new Error(CHANGED)
      const request = { ...pick(data, ['target', 'importance', 'branches', 'matchBranches']), lane,
        action: card.kind === 'delete' ? 'remove' : card.kind,
        ...(card.kind === 'add' ? {} : { oldText: required(card.previous) }),
        ...(card.kind === 'delete' ? {} : { content: body }) }
      result = await source.mutate('confirmation-mutate', request, signal)
    } else if (type === 'memory-spaces') {
      const memoryBodyId = required(data.memoryBodyId)
      const directory = await source.read<MemorySpaceCatalog>('body-directory', null, signal)
      if (!directory.items.some(item => item.id === memoryBodyId && item.active)) throw new Error('原记忆空间已停用或不存在。')
      if (card.kind === 'delete') {
        const id = required(data.id)
        if (await insight(source, memoryBodyId, id, signal) !== card.previous) throw new Error(CHANGED)
        result = await source.mutate('forget', { id, memoryBodyId }, signal)
      } else if (card.kind === 'add') {
        result = await source.mutate('remember', { ...pick(data, ['category', 'importance', 'tags', 'entities']), memoryBodyId, source: 'user', content: body }, signal)
      } else throw new Error(CHANGED)
    } else if (type === 'documents') {
      if (card.kind === 'replace') {
        const prior = await source.read<DocumentView>('document', { id: data.id }, signal)
        if (!prior || prior.revision !== data.revision || prior.content !== card.previous || prior.status !== 'active') throw new Error(CHANGED)
      } else if (card.kind !== 'add') throw new Error(CHANGED)
      result = await source.mutate('mutate', { ...pick(data, ['id', 'title', 'description', 'sourcePaths']),
        action: card.kind === 'add' ? 'create' : 'update', content: body, sessionIds: [session] }, signal)
    } else throw new Error('不支持该记忆来源。')
    if (!(type === 'runtime' ? fields(result).success === true : mutationResultCommitted(result))) throw new Error('记忆源尚未确认写入，草稿已保留。')
    return card.workspaceId === null ? '所有项目' : this.runtime.confirmationWorkspaces().find(item => resolve(item.path) === card.workspaceId)?.title || basename(card.workspaceId)
  }
}

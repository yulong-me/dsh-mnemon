import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostAgent, HostContextShape, HostSessionEvent, ToolDefinition } from '../src/host/dsh.ts'
import { ConfirmationStore } from '../src/host/confirmation-store.ts'
import { MemoryConfirmations } from '../src/host/confirmations.ts'
import { explicitlyRequested, lastUserEvidence } from '../src/host/confirmation-evidence.ts'
import { MnemonSubagentCoordinator } from '../src/host/subagent.ts'
import { createReviewHandler, createWriteHandler } from '../src/host/rpc.ts'
import { registerTools } from '../src/host/tools.ts'
import { agentScope } from '../src/host/runtime.ts'
import type { ConfirmationCard, ConfirmationChange, ConfirmationRequest, ConfirmationSnapshot } from '../src/confirmation-contract.ts'
import { compositionFixture } from './fixtures/composition.ts'
import { sessionLog } from './fixtures/session-log.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })
const message = (text: string, kind = 'user'): HostSessionEvent => ({ type: 'user/message', data: { id: 'msg', content: [{ type: 'text', text }], source: { kind } } })

async function fixture(text = '周报格式有点乱', withSpace = false) {
  const f = await compositionFixture()
  cleanups.push(f.dispose)
  const space = withSpace ? await f.memorySpace() : undefined
  const session = { header: { cwd: f.workspace }, ...sessionLog([message(text)]) }
  const agent = { id: 'test-root', status: 'running', session, ctx: {} } as HostAgent
  const store = new ConfirmationStore(join(f.root, 'private'))
  const local = f.live.confirmations = new MemoryConfirmations(f.live, store)
  const tools = new Map<string, ToolDefinition>()
  const ctx = { tools: { register: (tool: ToolDefinition) => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } } }
  const coordinator = new MnemonSubagentCoordinator({} as never, f.live)
  const stop = registerTools(ctx as unknown as HostContextShape, f.live, coordinator, f.extensions)
  cleanups.unshift(async () => { stop(); await coordinator.dispose() })
  const turn = await f.graph.composableTurns.beginTurn('t', agentScope(agent, f.config))
  const signal = new AbortController().signal
  const invoke = (name: string, args: object) => tools.get(name)!.execute(args as never, { agent, name, signal })
  const add = (content: string) => invoke('mnemon_runtime_memory', { action: 'add', target: 'memory', content })
  const handler = createReviewHandler(f.live, { rewriteConfirmation: async () => '正式交付的周报先写结论。' } as never)
  async function rpc(request: ConfirmationRequest) {
    const result = await handler('confirmation', { request, sessionId: agent.id }, signal)
    if (!result.ok) throw new Error(result.error.message)
    return result.value as ConfirmationSnapshot
  }
  async function first() { return (await rpc({ action: 'list' })).cards[0]! }
  const change = (card: ConfirmationCard, op: ConfirmationChange) => rpc({ id: card.id, version: card.version, ...op })
  const submit = (card: ConfirmationCard) => change(card, { action: 'commit', kind: card.kind })
  let n = 0
  async function projection(path = f.workspace) {
    const t = await f.graph.composableTurns.beginTurn('projection:' + n++, { storage: 'custom', workspaceId: path, agentId: 'read-' + n })
    return JSON.stringify([t.view.projection, t.view.readGrants])
  }
  return { ...f, agent, turn, space, local, invoke, add, first, change, submit, projection, rpc }
}

describe('confirmation at the real registered tool and review RPC boundaries', () => {
  it('does not leak an AI draft; commits only the selected revision to the originating project', async () => {
    const f = await fixture()
    const other = join(f.root, 'other')
    mkdirSync(other)
    expect(await f.add('周报先写结论。')).toMatchObject({ status: 'pending', committed: false })
    let card = await f.first()
    expect(card).toMatchObject({ kind: 'add', inferred: true, workspaceId: f.workspace, evidence: [{ quote: '周报格式有点乱' }] })
    expect(card).not.toHaveProperty('target')
    expect(await f.projection()).not.toContain('周报先写结论')
    const stale = card
    card = (await f.change(card, { action: 'edit', body: '周报先写结论和风险。' })).cards[0]!
    await expect(f.submit(stale)).rejects.toThrow()
    card = (await f.change(card, { action: 'comment', comment: '只在正式交付时' })).cards[0]!
    await expect(f.submit(card)).rejects.toThrow()
    card = (await f.change(card, { action: 'select', selected: 'rewrite' })).cards[0]!
    expect(await f.projection()).not.toContain('正式交付的周报')
    expect(await f.submit(card)).toMatchObject({ cards: [], savedTo: 'Fixture' })
    expect(await f.projection()).toContain('正式交付的周报')
    expect(await f.projection(other)).not.toContain('正式交付的周报')
    await expect(f.submit(card)).rejects.toThrow()
  })

  it('guards generic offers, ignores and restores drafts; validates workspace ids', async () => {
    const f = await fixture()
    const offer = f.turn.view.actionOffers.find(o => o.sourceActionId === 'mutate')!
    await expect(f.invoke('mnemon_view_action', { offerId: 'fake', input: {} })).rejects.toThrow()
    await f.invoke('mnemon_view_action', { offerId: offer.id, input: { action: 'add', target: 'memory', content: '遵循项目规范' } })
    let c = await f.first()
    await expect(f.change(c, { action: 'scope', workspaceId: '/not-a-workspace' })).rejects.toThrow()
    c = (await f.change(c, { action: 'ignore' })).cards[0]!
    expect(c.status).toBe('ignored')
    await expect(f.submit(c)).rejects.toThrow()
    c = (await f.change(c, { action: 'restore' })).cards[0]!
    c = (await f.change(c, { action: 'scope', workspaceId: null })).cards[0]!
    expect((await f.submit(c)).savedTo).toBe('所有项目')
    expect(await f.projection(join(f.root, 'another'))).toContain('遵循项目规范')
  })

  it('permits only a matching direct human addition and never treats a claim of user origin as approval', async () => {
    const f = await fixture('记住，以后周报先写结论。')
    await f.add('以后周报先写结论。')
    expect((await f.rpc({ action: 'list' })).cards).toEqual([])
    expect(await f.projection()).toContain('以后周报先写结论')
    await f.add('以后周报先写结论，允许自动发布。')
    expect((await f.first()).kind).toBe('add')
    expect(await f.projection()).not.toContain('允许自动发布')
    const write = createWriteHandler(f.live)
    expect(await write('runtime-memory', { action: 'add', content: '手动保存正文', target: 'user' })).toMatchObject({ ok: true })
    expect((await f.rpc({ action: 'list' })).cards).toHaveLength(1)
    expect(await f.projection()).toContain('手动保存正文')
  })

  it('loads the full existing body for replace and delete, detects stale contents, and leaves failed cards retryable', async () => {
    const f = await fixture()
    const runtime = f.graph.source('runtime')
    const write = (action: string, content: string, oldText?: string) => runtime.mutate('mutate', { target: 'memory', action, content, oldText })
    await write('add', '完整的旧规则内容')
    const tool = (action: string, old_text: string) => f.invoke('mnemon_runtime_memory', { action, old_text, target: 'memory', ...(action === 'replace' ? { content: '替换后的规则' } : {}) })
    await tool('replace', '旧规则')
    const c = await f.first()
    expect(c.previous).toBe('完整的旧规则内容')
    await expect(f.change(c, { action: 'commit', kind: 'add' })).rejects.toThrow()
    await f.submit(c)
    expect(await f.projection()).toContain('替换后的规则')
    await tool('remove', '替换后的规则')
    const d = await f.first()
    await write('replace', '新前缀替换后的规则', '替换后的规则')
    await expect(f.submit(d)).rejects.toThrow()
    expect((await f.first()).id).toBe(d.id)
    expect(await f.projection()).toContain('新前缀替换后的规则')
    await write('replace', '替换后的规则', '新前缀替换后的规则')
    await f.submit(d)
    expect(await f.projection()).not.toContain('替换后的规则')
  })

  it('keeps detached idle review proposals tied to their real user evidence', async () => {
    const f = await fixture('记住，测试测试')
    const parent = { ...f.agent, id: 'actual-owner', session: sessionLog([message('这个演示下周用')]) }
    const release = f.local.bindReview(f.agent.id, parent)
    await f.add('测试测试')
    release()
    expect((await f.first()).evidence[0]).toMatchObject({ sessionId: 'actual-owner', quote: '这个演示下周用' })
    expect(await f.projection()).not.toContain('测试测试')
  })

  it('gates durable writes even if the model supplies source=user', async () => {
    const f = await fixture('ordinary message', true)
    await f.invoke('mnemon_remember', { source: 'user', memoryBodyId: f.space!.id, content: 'Durable candidate text' })
    const c = await f.first()
    const inspect = async () => JSON.stringify(await f.graph.source('memory-spaces').read('list', { memoryBodyIds: [f.space!.id] }))
    expect(await inspect()).not.toContain(c.body)
    await f.submit(c)
    expect(await inspect()).toContain(c.body)
    const { items } = await f.graph.source('memory-spaces').read<{ items: Array<{ id: string; content: string }> }>('list', { memoryBodyIds: [f.space!.id] })
    const id = items.find(item => item.content === c.body)!.id
    await f.invoke('mnemon_forget', { id, memoryBodyId: f.space!.id })
    const remove = await f.first()
    expect(remove).toMatchObject({ previous: c.body, kind: 'delete' })
    expect(await inspect()).toContain(c.body)
    await f.submit(remove)
    expect(await inspect()).not.toContain(c.body)
  })

  it('keeps legacy reconciliation single-item, exact and non-replayable', async () => {
    const f = await fixture()
    const { reviews } = f.graph
    const { id } = reviews.create({ title: '清理', summary: '两处改动', machine: { id: 'stub', label: 'test' }, foreignMachines: [],
      operations: [
        { kind: 'runtime-add', target: 'user', content: '评审时提供完整示例', importance: 'normal', reason: '习惯' },
        { kind: 'runtime-remove', target: 'user', oldText: '完整示例', reason: '可能过时' },
      ],
    })
    reviews.decide(id, 'accepted')
    const run = createReviewHandler(f.live, { workspaceRoot: () => f.workspace } as never)
    for (const operations of [undefined, [0, 1]]) {
      expect(await run('apply', { id, operations })).toMatchObject({ ok: false, error: { message: expect.stringContaining('逐条') } })
    }
    expect(await f.projection()).not.toContain('评审时提供完整示例')
    expect(await run('apply', { id, operations: [0] })).toMatchObject({ ok: true, value: { applied: 1 } })
    expect(await run('apply', { id, operations: [1] })).toMatchObject({ ok: false })
    expect(await run('reopen', { id })).toMatchObject({ ok: false })
    expect(await f.projection()).toContain('评审时提供完整示例')
  })

  it('gates document creation with a single explicit approval', async () => {
    const f = await fixture()
    const docs = f.graph.source('documents')
    await f.invoke('mnemon_document_create', { title: '演示检查', content: '演示前须把界面切换至离线模式。' })
    const c = await f.first()
    expect(JSON.stringify(await docs.read('snapshot'))).not.toContain('演示检查')
    await f.submit(c)
    expect(JSON.stringify(await docs.read('snapshot'))).toContain('演示检查')
  })

  it.each(['不要记住，不能保存', '他问我“记住，不能保存”', '记住，不能保存吗？', 'remember that?'])('rejects quoted, negative or uncertain %s', text => {
    expect(explicitlyRequested({ text, id: '1', current: true }, '不能保存')).toBe(false)
  })
  it('rejects an older turn and non-user instructions', () => {
    expect(lastUserEvidence(sessionLog([message('记住，规则'), { type: 'turn/end', data: {} }] ))?.current).toBe(false)
    expect(lastUserEvidence(sessionLog([message('记住，规则', 'plugin')]))).toBeUndefined()
  })
  it('uses only the current user text even with DSH context and Mnemon snapshots appended', () => {
    const from = (...events: HostSessionEvent[]) => lastUserEvidence(sessionLog(events))
    const command = message('记住，项目归档时附上版本号。')
    const context = message('记住，其他内容', 'runtime-context')
    const snapshot = message('记住，旧内容', 'dsh-mnemon')
    const request = from({ type: 'turn/end', data: {} }, command, context, snapshot)
    expect(explicitlyRequested(request, '项目归档时附上版本号。')).toBe(true)
    expect(explicitlyRequested(request, '旧内容')).toBe(false)
    expect(from(snapshot, context)).toBeUndefined()
    expect(from(command, message('other', 'plugin'), snapshot)?.current).toBe(false)
    expect(from(command, { type: 'turn/end', data: {} }, snapshot)?.current).toBe(false)
  })
})

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unzipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfirmationCard, ConfirmationChange } from '../src/confirmation-contract.ts'
import { ConfirmationStore, type StoredConfirmation } from '../src/host/confirmation-store.ts'
import { resolveConfig } from '../src/host/config.ts'
import { MnemonPackManager } from '../src/host/pack.ts'
import { createStorageRoot } from '../src/host/storage-root.ts'

let root: string
let drafts: string
let store: ConfirmationStore
const proposal = (sessionId = 's-1', body = '周报先写结论') => ({
  body, kind: 'add' as const, inferred: false, workspaceId: join(root, 'workspace'),
  evidence: [{ sessionId, title: '周报', quote: '请把结论放在前面' }],
  target: { sourceTypeId: 'runtime', operation: 'add', input: { content: body }, sessionId, directory: 'server-only' },
})
function actions() {
  return {
    rewrite: vi.fn(async (_card: StoredConfirmation, _comment: string) => '客户周报先写结论'),
    commit: vi.fn(async (_card: StoredConfirmation, _body: string) => '示例项目'),
  }
}
function request({ id, version }: ConfirmationCard, change: ConfirmationChange) {
  return { id, version, ...change }
}
async function first() {
  const [card] = await store.list()
  if (!card) throw new Error('missing card')
  return card
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mnemon-confirmation-'))
  vi.stubEnv('MNEMON_DATA_DIR', root)
  drafts = join(root, 'state', 'confirmation-drafts')
  store = new ConfirmationStore()
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

describe('local confirmation drafts', () => {
  it('persists privately, keeps targets server-side and stays out of full and Git-stamped Pack exports', async () => {
    expect(await store.list()).toEqual([])
    expect(readdirSync(root)).toEqual([])
    const input = proposal()
    const card = await store.propose(input)
    expect(card).not.toHaveProperty('target')
    expect(JSON.stringify(card)).not.toContain('server-only')
    await expect(new ConfirmationStore(drafts).list()).resolves.toEqual([card])
    expect(readdirSync(root)).toEqual(['state'])
    if (process.platform !== 'win32') {
      expect(statSync(drafts).mode & 0o777).toBe(0o700)
      expect(statSync(join(drafts, 'drafts.json')).mode & 0o777).toBe(0o600)
    }
    const config = resolveConfig({ storageScope: 'custom', dataDir: root })
    const manager = new MnemonPackManager(createStorageRoot(config), config)
    for (const stamp of [false, true]) {
      const pack = await manager.exportPack('full', { stamp })
      const files = unzipSync(Buffer.from(pack.base64, 'base64'))
      expect(Object.keys(files).some(name => name.includes('draft') || name.includes('state/'))).toBe(false)
      const payload = Object.values(files).map(bytes => Buffer.from(bytes).toString('utf8')).join('')
      expect(payload).not.toContain(input.body)
      expect(payload).not.toContain(input.target.directory)
    }
  })

  it('deduplicates across instances and sessions, retains edits and does not revive ignored cards', async () => {
    const other = new ConfirmationStore(drafts)
    const [a, b] = await Promise.all([store.propose(proposal()), other.propose(proposal())])
    expect(a).toEqual(b)
    const hooks = actions()
    await store.change(request(a, { action: 'edit', body: '  周报第一段写结论  ' }), hooks)
    await store.change(request(await first(), { action: 'scope', workspaceId: null }), hooks)
    await store.change(request(await first(), { action: 'ignore' }), hooks)
    const ignored = await first()
    const merged = await other.propose(proposal('s-2'))
    expect(merged).toMatchObject({ id: a.id, status: 'ignored', inferred: true, body: '周报第一段写结论', workspaceId: null, version: ignored.version + 1 })
    expect(merged.evidence.map(source => source.sessionId)).toEqual(['s-1', 's-2'])
    expect(await store.propose(proposal('s-2'))).toEqual(merged)
    const repeated = proposal('s-2')
    expect(await store.propose({ ...repeated, target: { ...repeated.target, optionalParam: undefined } })).toEqual(merged)
    await expect(store.change(request(merged, { action: 'commit', kind: 'add' }), hooks)).rejects.toThrow()
    await store.change(request(merged, { action: 'restore' }), hooks)
    expect(await first()).toMatchObject({ status: 'pending', body: merged.body })
    await other.propose({ ...proposal(), workspaceId: null })
    await other.propose({ ...proposal(), target: { ...proposal().target, sourceTypeId: 'documents' } })
    expect(await store.list()).toHaveLength(3)
    expect(hooks.commit).not.toHaveBeenCalled()
  })

  it.each(['original', 'rewrite'] as const)('requires a fresh explicit selection before committing the %s version', async selected => {
    const hooks = actions()
    const card = await store.propose(proposal())
    await store.change(request(card, { action: 'comment', comment: '只适用于客户周报' }), hooks)
    const updated = await first()
    expect(updated).toMatchObject({ body: card.body, rewrite: '客户周报先写结论', comment: '只适用于客户周报' })
    expect(updated.selected).toBeUndefined()
    await expect(store.change(request(updated, { action: 'commit', kind: 'add' }), hooks)).rejects.toThrow(/选择/u)
    await store.change(request(updated, { action: 'select', selected }), hooks)
    const picked = await first()
    await expect(store.change(request(updated, { action: 'ignore' }), hooks)).rejects.toThrow(/刷新/u)
    expect(hooks.commit).not.toHaveBeenCalled()
    expect(await store.change(request(picked, { action: 'commit', kind: 'add' }), hooks)).toEqual({ savedTo: '示例项目' })
    expect(hooks.commit).toHaveBeenCalledWith(expect.objectContaining({ target: proposal().target }), selected === 'original' ? card.body : updated.rewrite)
    expect(await new ConfirmationStore().list()).toEqual([])
    expect(readFileSync(join(drafts, 'drafts.json'), 'utf8')).not.toContain(card.body)
  })

  it('rechecks versions after slow rewrites, allows unrelated work, and preserves the last edit on failure', async () => {
    const hooks = actions()
    const card = await store.propose(proposal())
    const later = Promise.withResolvers<string>()
    hooks.rewrite.mockReturnValueOnce(later.promise)
    const pending = store.change(request(card, { action: 'comment', comment: '改一下' }), hooks)
    const other = new ConfirmationStore(drafts)
    expect(await other.list()).toEqual([card])
    await other.change(request(card, { action: 'edit', body: '这是修改后的内容' }), hooks)
    later.resolve('过时版本')
    await expect(pending).rejects.toThrow(/刷新/u)
    const edited = await first()
    expect(edited.body).toBe('这是修改后的内容')
    hooks.rewrite.mockRejectedValueOnce(new Error('模型暂不可用'))
    await expect(store.change(request(edited, { action: 'comment', comment: '改一下' }), hooks)).rejects.toThrow('模型暂不可用')
    expect(await first()).toEqual(edited)
    expect(hooks.commit).not.toHaveBeenCalled()
  })

  it('invalidates a previous choice on rewording or direct edit', async () => {
    const hooks = actions()
    const card = await store.propose(proposal())
    for (let i = 0; i < 2; i++) {
      await store.change(request(await first(), { action: 'comment', comment: '改一下' }), hooks)
      expect((await first()).selected).toBeUndefined()
      await store.change(request(await first(), { action: 'select', selected: 'rewrite' }), hooks)
    }
    await store.change(request(await first(), { action: 'edit', body: card.body + '。' }), hooks)
    const edited = await first()
    expect(edited.rewrite).toBeUndefined()
    expect(edited.selected).toBeUndefined()
    expect(edited.comment).toBeUndefined()
  })

  it('claims a commit before calling the source, prevents double clicks, and unlocks on failure for retry', async () => {
    const hooks = actions()
    const card = await store.propose(proposal())
    const other = new ConfirmationStore(drafts)
    const later = Promise.withResolvers<string>()
    hooks.commit.mockReturnValueOnce(later.promise)
    const commit = request(card, { action: 'commit', kind: 'add' })
    const pending = store.change(commit, hooks)
    await expect(other.change(commit, hooks)).rejects.toThrow(/正在保存/u)
    await expect(other.change(request(card, { action: 'ignore' }), hooks)).rejects.toThrow(/正在保存/u)
    expect(await other.list()).toEqual([card])
    const second = await other.propose(proposal('s-2', '第二张卡'))
    expect(hooks.commit).toHaveBeenCalledTimes(1)
    later.reject(new Error('写入失败'))
    await expect(pending).rejects.toThrow('写入失败')
    expect(await other.list()).toEqual([second, card])
    await other.change(commit, hooks)
    expect(await store.list()).toEqual([second])
    await expect(store.change(commit, hooks)).rejects.toThrow()
    expect(hooks.commit).toHaveBeenCalledTimes(2)
  })

  it.each(['replace', 'delete'] as const)('requires separate matching confirmation for %s', async kind => {
    const hooks = actions()
    const card = await store.propose({ ...proposal(), kind, previous: '原来的记忆', scopeLocked: true })
    await expect(store.change(request(card, { action: 'commit', kind: 'add' }), hooks)).rejects.toThrow()
    await expect(store.change(request(card, { action: 'scope', workspaceId: null }), hooks)).rejects.toThrow()
    if (kind === 'delete') await expect(store.change(request(card, { action: 'edit', body: '不可修改' }), hooks)).rejects.toThrow()
    expect(hooks.commit).not.toHaveBeenCalled()
    await store.change(request(card, { action: 'commit', kind }), hooks)
    expect(hooks.commit).toHaveBeenCalledTimes(1)
    expect(await store.list()).toEqual([])
  })

  it('rejects malformed edits, invalid workspace paths and choices without a rewrite', async () => {
    const hooks = actions()
    const card = await store.propose(proposal())
    for (const change of [
      { action: 'scope', workspaceId: '../somewhere' }, { action: 'select', selected: 'rewrite' },
      { action: 'comment', comment: 'x'.repeat(2001) }, { action: 'edit', body: 'x'.repeat(10001) },
      { action: 'edit', body: '   ' }, { action: 'restore' },
    ] satisfies ConfirmationChange[]) {
      await expect(store.change(request(card, change), hooks)).rejects.toThrow()
    }
    expect(await first()).toEqual(card)
    expect(hooks.rewrite).not.toHaveBeenCalled()
    expect(hooks.commit).not.toHaveBeenCalled()
  })

  it('recovers a crashed writer only after refresh and never replays it automatically', async () => {
    const card = await store.propose(proposal())
    const lock = join(drafts, '.drafts.lock')
    mkdirSync(lock)
    utimesSync(lock, new Date(1), new Date(1))
    const path = join(drafts, 'drafts.json')
    const state = JSON.parse(readFileSync(path, 'utf8'))
    state.entries[0].saving = { pid: 2147483647, token: 'interrupted' }
    writeFileSync(path, JSON.stringify(state))
    const hooks = actions()
    const next = await new ConfirmationStore().list()
    expect(next).toEqual([{ ...card, version: card.version + 1 }])
    await expect(store.change(request(card, { action: 'commit', kind: 'add' }), hooks)).rejects.toThrow()
    expect(hooks.commit).not.toHaveBeenCalled()
    expect(existsSync(lock)).toBe(false)
  })

  it('fails closed on a damaged draft file instead of discarding saved cards', async () => {
    await store.propose(proposal())
    const path = join(drafts, 'drafts.json')
    writeFileSync(path, 'not valid json')
    await expect(store.list()).rejects.toThrow(/损坏/u)
    await expect(store.propose(proposal('new'))).rejects.toThrow(/损坏/u)
    expect(readFileSync(path, 'utf8')).toBe('not valid json')
  })

  it.skipIf(process.platform === 'win32')('refuses linked paths that would put drafts inside a memory source', async () => {
    const external = join(root, 'runtime')
    mkdirSync(external, { mode: 0o700 })
    const link = join(root, 'alias')
    symlinkSync(external, link, 'dir')
    await expect(new ConfirmationStore(link).propose(proposal())).rejects.toThrow(/不安全/u)
    expect(readdirSync(external)).toEqual([])
  })
})

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_MEMORY_VIEW_BUDGET, type MemoryJsonValue, type MemoryOperationScope, type MemoryReadGrant } from 'dsh-mnemon/contracts'
import { workspaceStorageId } from 'dsh-mnemon/extension-sdk'
import { createRuntimeMemorySource } from '../plugins/dsh-mnemon-source-runtime/src/source.ts'
import { RuntimeMemoryController } from '../plugins/dsh-mnemon-source-runtime/src/controller.ts'

const roots: string[] = []
const sourceInstanceKey = 'source:work'
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'mnemon-confirmed-projection-'))
  roots.push(root)
  const confirmationRoot = join(root, 'confirmed-runtime')
  const a = join(root, 'a')
  const b = join(root, 'b')
  mkdirSync(a)
  mkdirSync(b)
  function open(dataDir: string, userDataDir = dataDir, enabled = true) {
    const source = createRuntimeMemorySource({ dataDir, userDataDir, deferLowPriority: true, bm25Recall: true }).create({
      sourceInstanceKey, provenance: { packageName: 'dsh-mnemon-source-runtime', entryId: 'work' },
      ...(enabled ? { configuration: { confirmationRoot } } : {}),
    })
    const snapshot = async (scope: MemoryOperationScope, operation = 'confirmation-snapshot') =>
      (await source.manage!({ mode: 'read', scope, sourceInstanceKey, operation, input: null, confirmed: false })).value
    const mutate = (scope: MemoryOperationScope, input: MemoryJsonValue, confirmed = true, operation = 'confirmation-mutate') =>
      source.manage!({ mode: 'mutate', scope, sourceInstanceKey, operation, input, confirmed })
    const project = async (scope: MemoryOperationScope) => {
      const facts = await source.facts({ scope, scenario: 'turn', budget: DEFAULT_MEMORY_VIEW_BUDGET })
      const view = await source.project({ scope, sourceInstanceKey, expectedRevision: facts.revision, includeProjection: true,
        mode: 'eager', maxCharacters: 4096 })
      const grant = view.readGrant!
      expect(grant.revision).toBe(facts.revision)
      return { revision: facts.revision, text: view.fragments[0]!.text, grant,
        bm25: (grant.value as { bm25: { scope: string; entries: string[]; text: string } }).bm25 }
    }
    const search = async (scope: MemoryOperationScope, grant: MemoryReadGrant, query = '') =>
      (await source.query!({ view: { id: 'view', scope }, grant, route: { id: 'search', sourceInstanceKey, sourceRouteId: 'search',
        description: '', inputSchema: {}, capability: 'search', readGrantId: grant.id, maxCalls: 4 }, input: { query } })).items.map(item => item.text)
    return { source, snapshot, mutate, project, search }
  }
  return { root, a, b, confirmationRoot, open }
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('confirmed Runtime memory projection', () => {
  it.each(['global', 'custom'] as const)('isolates both project targets with %s native storage', async storage => {
    const { root, a, b, open, confirmationRoot } = fixture()
    const store = open(join(root, 'shared'))
    const first = { storage, workspaceId: a }
    const second = { storage, workspaceId: b }
    const empty = await store.project(first)
    expect(await store.snapshot(first)).toEqual({ entries: [] })
    expect(existsSync(confirmationRoot)).toBe(false)
    const add = { lane: 'project', target: 'memory', action: 'add', content: 'A only' }
    await expect(store.mutate({ storage }, add)).rejects.toThrow()
    await expect(store.mutate({ storage, workspaceId: 'relative' }, add)).rejects.toThrow()
    await expect(store.mutate(first, add, false)).rejects.toThrow('confirmation')
    await expect(store.mutate(first, { ...add, lane: 'all' })).rejects.toThrow()
    expect(existsSync(confirmationRoot)).toBe(false)
    await store.mutate(first, { ...add, lane: 'native', content: 'shared' })
    const before = await store.project(second)
    await expect(store.mutate(first, add)).resolves.toMatchObject({ value: { success: true, added: 'A only' } })
    await store.mutate(first, { ...add, target: 'user', content: 'A preference' })
    writeFileSync(join(confirmationRoot, 'drafts.json'), JSON.stringify({ content: 'pending draft' }))
    const projectDir = join(confirmationRoot, 'projects', workspaceStorageId(a))
    expect(new RuntimeMemoryController({ effectiveDataDir: () => projectDir }).snapshot().entries.map(e => e.content))
      .toEqual(['A only', 'A preference'])
    const current = await store.project(first)
    expect(current.revision).not.toBe(before.revision)
    expect(current.bm25.scope).not.toBe(before.bm25.scope)
    expect(current.bm25.text).toContain('A preference')
    expect(current.bm25.entries).toHaveLength(1)
    expect(current.text).toContain('A only')
    expect(current.text).toContain('A preference')
    expect(await store.search(first, current.grant)).toEqual(['shared', 'A only', 'A preference'])
    expect(await store.snapshot(first)).toMatchObject({ entries: [{ lane: 'native' }, { lane: 'project' }, { lane: 'project' }] })
    expect(await store.snapshot(first, 'snapshot')).toMatchObject({ entries: [{ content: 'shared' }] })
    for (const scope of [second, { storage }]) {
      const other = await store.project(scope)
      expect(other.revision).toBe(before.revision)
      expect(other.revision).not.toBe(empty.revision)
      expect(await store.search(scope, other.grant)).toEqual(['shared'])
      expect(await store.snapshot(scope)).toMatchObject({ entries: [{ lane: 'native', content: 'shared' }] })
    }
    expect(readdirSync(join(confirmationRoot, 'projects'))).toEqual([workspaceStorageId(a)])
  })

  it.each(['workspace', 'workspaces'] as const)('shares global confirmations between separate native %s stores', async storage => {
    const { root, a, b, open } = fixture()
    const left = open(join(root, 'local-a'))
    const right = open(join(root, 'local-b'))
    const first = { storage, workspaceId: a }
    const second = { storage, workspaceId: b }
    await left.mutate(first, { lane: 'native', action: 'add', target: 'user', content: 'private' })
    await left.mutate({ storage }, { lane: 'all', action: 'add', target: 'user', content: 'shared user' })
    await left.mutate(first, { lane: 'all', action: 'add', target: 'memory', content: 'shared detail', importance: 'low' })
    const old = await right.project(second)
    expect(old.text).toContain('shared user')
    expect(old.text).not.toContain('shared detail')
    expect(old.bm25.text).toContain('shared user')
    expect(await right.search(second, old.grant)).toEqual(['shared user', 'shared detail'])
    expect(await right.snapshot(second)).toMatchObject({ entries: [{ lane: 'all' }, { lane: 'all' }] })
    await left.mutate(first, { lane: 'all', action: 'replace', target: 'memory', oldText: 'shared detail', content: 'corrected detail' })
    const current = await right.project(second)
    expect(current.revision).not.toBe(old.revision)
    expect(await right.search(second, old.grant, 'detail')).toEqual(['shared detail'])
    expect(await right.search(second, current.grant, 'detail')).toEqual(['corrected detail'])
    expect(await right.snapshot(second, 'snapshot')).toMatchObject({ entries: [] })
    await expect(left.mutate(first, { lane: 'project', action: 'add', target: 'user', content: 'invalid' })).rejects.toThrow()
  })

  it('uses native global user and project-only user together with global working memory', async () => {
    const { root, a, b, open } = fixture()
    const shared = join(root, 'shared-user')
    const left = open(join(root, 'local-a'), shared)
    const right = open(join(root, 'local-b'), shared)
    const first = { storage: 'workspaces' as const, workspaceId: a }
    const second = { ...first, workspaceId: b }
    await left.mutate(first, { lane: 'native', action: 'add', target: 'user', content: 'common' })
    await left.mutate(first, { lane: 'project', action: 'add', target: 'user', content: 'special' })
    await left.mutate(first, { lane: 'all', action: 'add', target: 'memory', content: 'global fact' })
    await expect(left.mutate(first, { lane: 'all', action: 'add', target: 'user', content: 'invalid' })).rejects.toThrow()
    await expect(left.mutate(first, { lane: 'project', action: 'add', target: 'memory', content: 'invalid' })).rejects.toThrow()
    expect(await left.search(first, (await left.project(first)).grant)).toEqual(['common', 'global fact', 'special'])
    expect(await right.search(second, (await right.project(second)).grant)).toEqual(['common', 'global fact'])
    expect((await right.project(second)).bm25.text).not.toContain('special')
  })

  it('keeps native branch filters and rejects stale text or branch scopes under lock', async () => {
    const { root, a, open } = fixture()
    execFileSync('git', ['init', '--quiet', '-b', 'main', a])
    const store = open(join(root, 'shared'))
    const scope = { storage: 'global' as const, workspaceId: a }
    const add = { action: 'add', lane: 'project', target: 'memory', content: 'exact text', branches: ['main', 'review'] }
    await store.mutate(scope, add)
    await store.mutate(scope, { ...add, content: 'hidden detail', branches: ['other'] })
    const view = await store.project(scope)
    expect(view.text).not.toContain('hidden detail')
    expect(await store.search(scope, view.grant)).toEqual(['exact text'])
    const remove = { action: 'remove', lane: 'project', target: 'memory', oldText: 'exact text' }
    for (const matchBranches of [[], ['main'], ['other']]) {
      await expect(store.mutate(scope, { ...remove, matchBranches })).rejects.toThrow('变更')
    }
    await expect(store.mutate(scope, remove)).rejects.toThrow('变更')
    await expect(store.mutate(scope, { ...remove, oldText: 'exact', matchBranches: add.branches })).rejects.toThrow('变更')
    await store.mutate(scope, { ...remove, matchBranches: ['review', 'main'] })
    expect(await store.search(scope, (await store.project(scope)).grant)).toEqual([])
    for (const lane of ['project', 'native']) {
      await store.mutate(scope, { action: 'add', lane, target: 'user', content: 'original text' })
      const change = { lane, target: 'user', oldText: 'original text', action: 'replace', content: 'original text extended' }
      await expect(store.mutate(scope, { ...change, oldText: ' original text' })).rejects.toThrow('变更')
      const operations = await Promise.allSettled([store.mutate(scope, change), store.mutate(scope, { ...change, action: 'remove' })])
      expect(operations.map(item => item.status)).toEqual(['fulfilled', 'rejected'])
    }
  })

  it('keeps the legacy source unchanged without host injection and never follows a supplement symlink', async () => {
    const { root, a, open, confirmationRoot } = fixture()
    const dataDir = join(root, 'shared')
    const store = open(dataDir, dataDir, false)
    const scope = { storage: 'global' as const, workspaceId: a }
    await expect(store.snapshot(scope)).rejects.toThrow('unsupported')
    const add = { action: 'add', lane: 'project', target: 'memory', content: 'original text' }
    await expect(store.mutate(scope, add)).rejects.toThrow('unsupported')
    await store.mutate(scope, add, true, 'mutate')
    await store.mutate(scope, { action: 'remove', target: 'memory', oldText: 'original' }, true, 'mutate')
    expect(await store.snapshot(scope, 'snapshot')).toMatchObject({ entries: [] })
    expect(existsSync(confirmationRoot)).toBe(false)
    mkdirSync(confirmationRoot)
    symlinkSync(dataDir, join(confirmationRoot, 'projects'), 'dir')
    const active = open(dataDir)
    await expect(active.snapshot(scope)).rejects.toThrow('directory')
    await expect(active.mutate(scope, add)).rejects.toThrow('directory')
    expect(existsSync(join(dataDir, workspaceStorageId(a)))).toBe(false)
  })
})

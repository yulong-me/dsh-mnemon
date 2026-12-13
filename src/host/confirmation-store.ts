import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, rmdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { ConfirmationCard, ConfirmationEvidence, ConfirmationRequest } from '../confirmation-contract.ts'
import { canonicalMemoryJson } from '../core/definitions.ts'
import { resolveGlobalDataDir } from './config/paths.ts'
import { writeAtomicJsonSync } from './fs-atomic.ts'

export interface StoredConfirmation extends ConfirmationCard {
  target: Record<string, unknown>
}

type Proposal = Omit<StoredConfirmation, 'id' | 'version' | 'createdAt' | 'status'>
type Request = Exclude<ConfirmationRequest, { action: 'list' }>
interface Hooks {
  rewrite(card: StoredConfirmation, comment: string): Promise<string>
  commit(card: StoredConfirmation, text: string): Promise<string>
}
interface Entry {
  // Retain the proposal's original identity even after the user edits the draft.
  key: string
  card: StoredConfirmation
  saving?: { pid: number; token: string }
}

const BODY_LIMIT = 10_000
const COMMENT_LIMIT = 2_000
const CORRUPT = '记忆草稿文件损坏，已保留原文件。'
const STALE = '这张卡片已更新，请刷新后再试。'

function text(value: unknown, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0')) {
    throw new Error(`内容不能为空，也不能超过 ${limit} 个字符。`)
  }
  return value.trim()
}

function scope(value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) throw new Error('请选择有效的项目。')
  return value
}

function evidence({ sessionId, title, quote }: ConfirmationEvidence): ConfirmationEvidence {
  if (typeof sessionId !== 'string' || !sessionId || typeof title !== 'string' || typeof quote !== 'string') throw new Error('记忆出处无效。')
  return { sessionId, title, quote }
}

// Explicitly project client-visible data, including the fields of each source.
// No write parameters, provider details or transaction markers cross the RPC boundary.
function visible(c: StoredConfirmation): ConfirmationCard {
  return {
    id: c.id, version: c.version, createdAt: c.createdAt, status: c.status, kind: c.kind,
    body: c.body, workspaceId: c.workspaceId, inferred: c.inferred, evidence: c.evidence.map(evidence),
    ...(c.previous === undefined ? {} : { previous: c.previous }),
    ...(c.scopeLocked === undefined ? {} : { scopeLocked: c.scopeLocked }),
    ...(c.comment === undefined ? {} : { comment: c.comment }),
    ...(c.rewrite === undefined ? {} : { rewrite: c.rewrite }),
    ...(c.selected === undefined ? {} : { selected: c.selected }),
  }
}

function check(entry: Entry): void {
  const c = entry.card
  if (!c || !c.id || typeof c.id !== 'string' || !Number.isSafeInteger(c.version) || c.version < 1
    || typeof c.createdAt !== 'string' || !['pending', 'ignored'].includes(c.status)
    || !['add', 'replace', 'delete'].includes(c.kind) || typeof c.inferred !== 'boolean'
    || (c.scopeLocked !== undefined && typeof c.scopeLocked !== 'boolean')
    || (c.previous !== undefined && typeof c.previous !== 'string')
    || !Array.isArray(c.evidence) || !c.target || typeof c.target !== 'object' || Array.isArray(c.target)
    || (c.selected !== undefined && (!c.rewrite || !['original', 'rewrite'].includes(c.selected)))
    || !/^[a-f0-9]{64}$/u.test(entry.key)
    || (entry.saving !== undefined && (!Number.isSafeInteger(entry.saving.pid) || entry.saving.pid <= 0 || typeof entry.saving.token !== 'string'))) {
    throw new Error(CORRUPT)
  }
  text(c.body, BODY_LIMIT)
  scope(c.workspaceId)
  c.evidence.forEach(evidence)
  if (c.rewrite !== undefined) text(c.rewrite, BODY_LIMIT)
  if (c.comment !== undefined) text(c.comment, COMMENT_LIMIT)
}

function current(entries: Entry[], request: Request): Entry {
  const entry = entries.find(item => item.card.id === request.id)
  if (!entry || request.version !== entry.card.version) throw new Error(STALE)
  if (entry.saving) throw new Error('这张卡片正在保存，请稍后再试。')
  if (entry.card.status !== (request.action === 'restore' ? 'ignored' : 'pending')) throw new Error(STALE)
  if (entry.card.kind === 'delete' && !['ignore', 'restore', 'commit'].includes(request.action)) throw new Error('删除卡片不能编辑。')
  return entry
}

function interrupted({ saving }: Entry): boolean {
  if (!saving) return false
  try { process.kill(saving.pid, 0); return false } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

function privatePath(path: string, directory: boolean): boolean {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return false
  if ((directory ? !info.isDirectory() : !info.isFile()) || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
    throw new Error('记忆草稿路径或访问权限不安全。')
  }
  return true
}

/**
 * Local-only host state, outside every Pack payload and all recall sources.
 * Git sync and automatic backup export the Pack, never this directory.
 */
export class ConfirmationStore {
  private readonly file: string

  constructor(private readonly directory = join(resolveGlobalDataDir(), 'state', 'confirmation-drafts')) {
    if (!isAbsolute(directory)) throw new Error('记忆草稿目录必须是绝对路径。')
    this.file = join(directory, 'drafts.json')
  }

  async list(): Promise<ConfirmationCard[]> {
    const entries = this.read()
    if (!entries.some(interrupted)) return entries.map(entry => visible(entry.card))
    // Never replay an interrupted write. A fresh human decision is required.
    return this.transaction(latest => {
      for (const entry of latest) {
        if (!interrupted(entry)) continue
        delete entry.saving
        entry.card.version++
      }
      return latest.map(entry => visible(entry.card))
    })
  }

  async propose(input: Proposal): Promise<ConfirmationCard> {
    const card: StoredConfirmation = {
      ...structuredClone(input), id: randomUUID(), version: 1, createdAt: new Date().toISOString(), status: 'pending',
      body: text(input.body, BODY_LIMIT), evidence: input.evidence.map(evidence),
      // Compare the exact JSON that survives a restart, omitting optional undefined fields.
      target: JSON.parse(JSON.stringify(input.target)) as Record<string, unknown>,
    }
    if (card.kind === 'add' && new Set(card.evidence.map(item => item.sessionId)).size > 1) card.inferred = true
    const { sessionId: _session, ...target } = card.target
    const key = createHash('sha256').update(canonicalMemoryJson({
      kind: card.kind, body: card.body, previous: card.previous ?? null, scope: card.workspaceId, target,
    })).digest('hex')
    check({ key, card })
    return this.transaction(entries => {
      const match = entries.find(item => item.key === key)
      if (!match) {
        entries.unshift({ key, card })
        return visible(card)
      }
      const old = match.card
      if (old.kind === 'add' && !match.saving) {
        const sessions = new Set(old.evidence.map(source => source.sessionId))
        const oldCount = sessions.size
        for (const source of card.evidence) {
          if (sessions.has(source.sessionId)) continue
          sessions.add(source.sessionId)
          old.evidence.push(source)
        }
        if (sessions.size > oldCount) {
          if (sessions.size > 1) old.inferred = true
          old.version++
        }
      }
      return visible(old)
    })
  }

  async change(request: Request, hooks: Hooks): Promise<{ savedTo?: string }> {
    // Keep a stable snapshot while a rewrite or a competing process is awaited.
    request = { ...request }
    if (request.action === 'commit') return this.commit(request, hooks)
    let revision: { comment: string; rewrite: string } | undefined
    if (request.action === 'comment') {
      const card = current(this.read(), request).card
      const comment = text(request.comment, COMMENT_LIMIT)
      // The model may take minutes. Re-check the version after it returns, without
      // holding a lock or letting a late answer overwrite a newer edit.
      revision = { comment, rewrite: text(await hooks.rewrite(card, comment), BODY_LIMIT) }
    }
    return this.transaction(entries => {
      const { card } = current(entries, request)
      switch (request.action) {
        case 'edit':
          card.body = text(request.body, BODY_LIMIT)
          delete card.comment
          delete card.rewrite
          delete card.selected
          break
        case 'scope':
          if (card.scopeLocked || card.kind !== 'add') throw new Error('这条记忆的适用范围不能修改。')
          card.workspaceId = scope(request.workspaceId)
          break
        case 'comment':
          Object.assign(card, revision)
          delete card.selected
          break
        case 'select':
          if (!card.rewrite || !['original', 'rewrite'].includes(request.selected)) throw new Error('请选择已有版本。')
          card.selected = request.selected
          break
        case 'ignore': card.status = 'ignored'; break
        case 'restore': card.status = 'pending'; break
        default: throw new Error('不支持的记忆卡片操作。')
      }
      card.version++
      return {}
    })
  }

  private async commit(request: Extract<Request, { action: 'commit' }>, hooks: Hooks): Promise<{ savedTo: string }> {
    const token = randomUUID()
    const card = await this.transaction(entries => {
      const entry = current(entries, request)
      if (entry.card.kind !== request.kind) throw new Error('请单独确认对应的记忆操作。')
      if (entry.card.rewrite !== undefined && !entry.card.selected) throw new Error('请先选择原稿或改稿。')
      entry.saving = { pid: process.pid, token }
      return entry.card
    })
    let savedTo: string | undefined
    try {
      savedTo = await hooks.commit(card, card.selected === 'rewrite' ? card.rewrite! : card.body)
      return { savedTo }
    } finally {
      await this.transaction(entries => {
        const index = entries.findIndex(item => item.saving?.token === token)
        if (index === -1) throw new Error(STALE)
        if (savedTo === undefined) delete entries[index]!.saving
        else entries.splice(index, 1)
      })
    }
  }

  private read(): Entry[] {
    if (!privatePath(this.directory, true) || !privatePath(this.file, false)) return []
    const serialized = readFileSync(this.file, 'utf8')
    try {
      const state = JSON.parse(serialized) as { version: number; entries: Entry[] }
      if (state.version !== 1 || !Array.isArray(state.entries)) throw new Error(CORRUPT)
      state.entries.forEach(check)
      if (new Set(state.entries.map(entry => entry.card.id)).size !== state.entries.length) throw new Error(CORRUPT)
      return state.entries
    } catch { throw new Error(CORRUPT) }
  }

  private async transaction<T>(apply: (entries: Entry[]) => T): Promise<T> {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    privatePath(this.directory, true)
    const lock = join(this.directory, '.drafts.lock')
    // Only the synchronous read/modify/atomic-rename section owns this lock.
    for (let attempt = 0; ; attempt++) {
      try { mkdirSync(lock, { mode: 0o700 }); break } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if (attempt >= 100) throw new Error('记忆草稿正在更新，请稍后重试。')
        const info = lstatSync(lock, { throwIfNoEntry: false })
        if (info?.isDirectory() && Date.now() - info.mtimeMs > 30_000) {
          try { rmdirSync(lock) } catch { /* another writer recovered it */ }
        }
        await delay(10)
      }
    }
    try {
      const entries = this.read()
      const result = apply(entries)
      writeAtomicJsonSync(this.file, { version: 1, entries }, { mode: 0o600, dirMode: 0o700, flag: 'wx', indent: 0 })
      return result
    } finally { rmdirSync(lock) }
  }
}

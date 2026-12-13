import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  IconArchiveOutlineRegular as Archive, IconCheckOutlineMedium as Check,
  IconChevronDownOutlineRegular as Down, IconChevronLeftOutlineRegular as Left,
  IconChevronRightOutlineRegular as Right, IconChevronUpOutlineRegular as Up,
  IconCloseOutlineRegular as Close, IconEditOutlineRegular as Edit,
  IconFolderOpenOutlineRegular as Folder, IconGlobeOutlineRegular as Globe,
  IconSparkleRegular as Sparkle, IconTrashOutlineRegular as Trash,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConfirmationCard, ConfirmationChange, ConfirmationSnapshot } from '../confirmation-contract.ts'
import type { ClientConnectionHandle } from '../host/protocol.ts'
import { MnemonClient } from './api.ts'
import { useDocumentVisible } from './document-visibility.ts'
import css from './MemoryConfirmationDock.module.css'

type Page = 'closed' | 'pending' | 'ignored'
type Workspaces = ConfirmationSnapshot['workspaces']
type Draft = { edit?: string; comment?: string }
type Change = (card: ConfirmationCard, change: ConfirmationChange) => void
interface SessionUpdates { subscribe(callback: () => void): () => void }
interface DockProps { connection: ClientConnectionHandle; sessionId?: string; sessions?: SessionUpdates }

function Bookmark(): JSX.Element {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M13 4H6a1 1 0 0 0-1 1v16l7-4 7 4V11M18 2v6m-3-3h6" />
  </svg>
}

function scopeName(card: ConfirmationCard, workspaces: Workspaces): string {
  return card.workspaceId === null ? '所有项目' : workspaces.find(item => item.id === card.workspaceId)?.name || card.workspaceId
}

function Scope({ card, workspaces, disabled, change }: {
  card: ConfirmationCard; workspaces: Workspaces; disabled: boolean; change: Change
}): JSX.Element {
  const current = scopeName(card, workspaces)
  const locked = card.kind !== 'add' || card.scopeLocked
  const missing = card.workspaceId && !workspaces.some(item => item.id === card.workspaceId)
  return <div className={css.scope}>
    适用范围
    <div className={css.scopeField} title={card.workspaceId ?? current}>
      {card.workspaceId ? <Folder size={17} /> : <Globe size={17} />}<span>{current}</span>
      {!locked && <><Down size={15} />
        <select aria-label="适用范围" disabled={disabled} value={card.workspaceId ?? ''}
          onChange={e => change(card, { action: 'scope', workspaceId: e.currentTarget.value || null })}>
          {missing && <option value={card.workspaceId ?? ''}>{current}</option>}
          {workspaces.map(item => <option key={item.id} value={item.id} title={item.id}>
            {workspaces.some(other => other.name === item.name && other.id !== item.id) ? item.id : item.name}
          </option>)}
          <option value="">所有项目</option>
        </select>
      </>}
    </div>
  </div>
}

function Modal({ children, close, flip, titleId }: {
  children: ReactNode; close: () => void; flip: (direction: number) => void; titleId: string
}): JSX.Element {
  const ref = useRef<HTMLDialogElement>(null)
  const start = useRef<{ x: number; y: number } | null>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    if (el.showModal) el.showModal()
    else el.open = true
    el.focus()
    return () => { el.close?.() }
  }, [])
  return createPortal(<dialog ref={ref} className={css.overlay} aria-labelledby={titleId} aria-modal="true" tabIndex={-1}
    onCancel={e => { e.preventDefault(); close() }}
    onClick={e => { e.stopPropagation(); if (e.target === e.currentTarget) close() }}
    onKeyDown={e => {
      e.stopPropagation()
      if (e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      if (e.key === 'Escape') { e.preventDefault(); close() }
      if ((e.target as Element).closest('textarea,select,input,[role="radiogroup"]')) return
      if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.repeat) {
        e.preventDefault()
        flip(e.key === 'ArrowLeft' ? -1 : 1)
      }
    }}
    onTouchStart={e => {
      const p = e.touches[0]
      start.current = p && e.touches.length === 1 && !(e.target as Element).closest('button,textarea,select,input,label')
        ? { x: p.clientX, y: p.clientY } : null
    }}
    onTouchEnd={e => {
      const p = e.changedTouches[0]
      const origin = start.current
      start.current = null
      if (p && origin && Math.abs(p.clientX - origin.x) > Math.max(65, 1.5 * Math.abs(p.clientY - origin.y))) flip(p.clientX > origin.x ? -1 : 1)
    }}>
    {children}
  </dialog>, document.body)
}

function CardBody({ card, workspaces, draft, update, busy, change }: {
  card: ConfirmationCard; workspaces: Workspaces; draft: Draft; update: (value: Draft) => void
  busy: ConfirmationChange['action'] | undefined; change: Change
}): JSX.Element {
  const [evidence, setEvidence] = useState(false)
  const editing = draft.edit !== undefined
  const disabled = !!busy
  const comment = draft.comment ?? ''
  const revising = !!card.rewrite && draft.comment === undefined
  const send = () => { if (comment.trim() && !disabled) change(card, { action: 'comment', comment: comment.trim() }) }
  const refs = new Set(card.evidence.map(item => item.sessionId)).size
  return <div className={css.scroll}>
    <div className={css.meta}>
      <span className={css.tag} data-tone={card.inferred ? 'inferred' : card.kind}>
        {card.inferred ? <><Sparkle size={14} />推测</> : card.kind === 'replace' ? '替换' : card.kind === 'delete' ? '删除' : '对话提取'}
      </span>
      {refs > 0 && <button type="button" className={css.plain} onClick={() => setEvidence(!evidence)} aria-expanded={evidence}>
        来自 {refs} 段对话 {evidence ? <Up size={15} /> : <Down size={15} />}
      </button>}
      {card.kind === 'add' && !editing && !revising && <button type="button" className={css.plain} disabled={disabled || !!comment.trim()}
        onClick={() => update({ edit: card.body })}><Edit size={16} />编辑</button>}
    </div>
    {evidence && <div className={css.sources}>{card.evidence.map((item, index) => <div key={index}>
      <strong title={item.sessionId}>{item.title || item.sessionId}</strong>
      <p>{item.quote}</p>
    </div>)}</div>}
    {card.kind === 'delete' ? <>
      <h3 className={css.body}>删除这条记忆？</h3>
      <p className={css.previous}>{card.previous || card.body}</p>
      <p className={css.warning}>确认删除后，AI 将不再使用这条记忆。</p>
    </> : card.kind === 'replace' ? <div className={css.pair}>
      <div><strong>原记忆</strong><p>{card.previous}</p></div>
      <div><strong>新记忆</strong><p>{card.selected === 'rewrite' ? card.rewrite : card.body}</p></div>
    </div> : editing ? <>
      <div className={css.editor}>
        <textarea autoFocus aria-label="编辑记忆正文" maxLength={10000} value={draft.edit} disabled={disabled}
          onChange={e => update({ edit: e.currentTarget.value })} />
        <span>{draft.edit?.length} / 10000</span>
      </div>
      <div className={css.editActions}>
        <button type="button" disabled={disabled} onClick={() => update({})}>取消</button>
        <button type="button" className={css.primary} disabled={disabled || !draft.edit?.trim()}
          onClick={() => change(card, { action: 'edit', body: draft.edit!.trim() })}>完成编辑</button>
      </div>
    </> : revising ? <>
      <button type="button" className={css.recomment} aria-label="修改评论" disabled={disabled}
        onClick={() => update({ comment: card.comment ?? '' })}>你的评论<span>{card.comment}</span><Edit size={16} /></button>
      <div className={css.versions} role="radiogroup" aria-label="选择记忆版本">
        {(['original', 'rewrite'] as const).map(value => <label key={value} data-picked={card.selected === value}>
          <input type="radio" name="mnemon-confirmation-version" disabled={disabled} checked={card.selected === value}
            onChange={() => change(card, { action: 'select', selected: value })} />
          {value === 'original' ? '原稿' : 'AI 改稿'}
          <p>{value === 'original' ? card.body : card.rewrite}</p>
        </label>)}
      </div>
    </> : <p className={css.body} data-long={card.body.length > 65}>{card.body}</p>}
    <Scope card={card} workspaces={workspaces} disabled={disabled || editing} change={change} />
    {card.kind === 'add' && !editing && !revising && <>
      <div className={css.comment} data-filled={!!comment}>
        <svg width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" fill="none" aria-hidden>
          <path d="M4.5 16.2a9 9 0 1 1 3.4 3.5L3 21l1.5-4.8Z" />
        </svg>
        <textarea aria-label="评论，让 AI 修改" placeholder="评论，让 AI 修改…" maxLength={2000}
          value={comment} autoFocus={!!card.rewrite} disabled={disabled} rows={1}
          onChange={e => update({ comment: e.currentTarget.value })}
          onKeyDown={e => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) { e.preventDefault(); send() }
          }} />
        <button type="button" className={css.primary} aria-label="提交评论" onClick={send} disabled={disabled || !comment.trim()}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M12 20V4m-7 7 7-7 7 7" />
          </svg>
        </button>
      </div>
      {card.rewrite && <button type="button" className={css.plain} disabled={disabled} onClick={() => update({})}>返回选版</button>}
    </>}
  </div>
}

export function MemoryConfirmationDock({ connection, sessionId, sessions }: DockProps): JSX.Element {
  const client = useMemo(() => new MnemonClient(connection, sessionId), [connection, sessionId])
  return <ConfirmationQueue key={sessionId} client={client} sessions={sessions} />
}

function ConfirmationQueue({ client, sessions }: { client: MnemonClient; sessions: SessionUpdates | undefined }): JSX.Element | null {
  const [snapshot, setSnapshot] = useState<ConfirmationSnapshot>({ cards: [], workspaces: [] })
  const [page, setPage] = useState<Page>('closed')
  const [current, setCurrent] = useState<string>()
  const [inputs, setInputs] = useState<Record<string, Draft>>({})
  const [busy, setBusy] = useState<ConfirmationChange['action']>()
  const [error, setError] = useState<{ action: ConfirmationChange['action']; message: string }>()
  const [notice, setNotice] = useState('')
  const [load, setLoad] = useState<'loading' | 'ready' | 'failed' | 'denied'>('loading')
  const [completed, setCompleted] = useState(false)
  const [retry, setRetry] = useState(0)
  const writing = useRef(false)
  const timer = useRef<number | undefined>(undefined)
  const generation = useRef(0)
  const titleId = useId()
  const visible = useDocumentVisible()
  const pending = snapshot.cards.filter(item => item.status === 'pending')
  const ignored = snapshot.cards.filter(item => item.status === 'ignored')
  const index = Math.max(0, pending.findIndex(item => item.id === current))
  const card = pending[index]
  const archive = page === 'ignored'
  const refreshable = page === 'closed' || (!archive && !card && !completed)
  const draft = card && inputs[card.id] || {}
  const title = archive ? '已忽略' : card?.kind === 'delete' ? '删除记忆' : card?.kind === 'replace' ? '替换记忆' : '记忆确认'

  useEffect(() => () => {
    generation.current++
    window.clearTimeout(timer.current)
    writing.current = false
  }, [client])

  // Freeze the displayed snapshot while the person is deciding. A stale
  // version is rejected by the host, never silently applied to another card.
  useEffect(() => {
    if (!visible || !refreshable || busy) return
    let active = true
    let loading = false
    const refresh = async () => {
      if (loading || writing.current) return
      loading = true
      try {
        const next = await client.confirmation({ action: 'list' })
        if (active) {
          setSnapshot(next)
          setLoad('ready')
        }
      } catch (cause) {
        if (active) {
          const denied = cause instanceof Error && /remoteAccess|forbidden|permission denied|无权|权限不足/i.test(cause.message)
          if (denied) setSnapshot({ cards: [], workspaces: [] })
          setLoad(denied ? 'denied' : 'failed')
          if (denied) setPage('closed')
        }
      } finally { loading = false }
    }
    void refresh()
    // Session updates arrive in bursts while a turn settles. Coalesce them
    // and retain a fallback poll for drafts from other windows and sessions.
    let settle: number | undefined
    const unsubscribe = sessions?.subscribe(() => {
      window.clearTimeout(settle)
      settle = window.setTimeout(refresh, 600)
    })
    const poll = window.setInterval(refresh, 15000)
    window.addEventListener('focus', refresh)
    return () => {
      active = false
      unsubscribe?.()
      window.clearTimeout(settle)
      window.clearInterval(poll)
      window.removeEventListener('focus', refresh)
    }
  }, [client, sessions, visible, refreshable, busy, retry])

  function update(target: ConfirmationCard, next: Draft): void {
    setInputs(previous => ({ ...previous, [target.id]: next }))
    setError(undefined)
  }
  function navigate(next: Page): void {
    if (writing.current && next !== 'closed') return
    setError(undefined)
    setPage(next)
  }
  function flip(direction: number): void {
    if (archive || writing.current || pending.length < 2) return
    setError(undefined)
    setCurrent(pending[(index + direction + pending.length) % pending.length]!.id)
  }
  async function change(target: ConfirmationCard, change: ConfirmationChange): Promise<void> {
    if (writing.current) return
    writing.current = true
    setBusy(change.action)
    setError(undefined)
    const token = generation.current
    const finish = () => {
      writing.current = false
      setBusy(undefined)
      setNotice('')
    }
    try {
      const next = await client.confirmation({ ...change, id: target.id, version: target.version })
      if (token !== generation.current) return
      const advance = change.action === 'commit' || change.action === 'ignore'
      const apply = () => {
        setSnapshot(next)
        if (change.action !== 'scope' && change.action !== 'select') update(target, {})
        if (advance) {
          setCompleted(!next.cards.some(row => row.status === 'pending'))
          setCurrent(pending[(index + 1) % pending.length]?.id)
        }
        else if (change.action === 'restore') {
          setCompleted(false)
          setCurrent(target.id)
          setPage(previous => previous === 'closed' ? 'closed' : 'pending')
        } else setCurrent(target.id)
        finish()
      }
      if (advance) {
        const destination = next.savedTo || scopeName(target, snapshot.workspaces)
        setNotice(change.action === 'ignore' ? '已移入已忽略' : target.kind === 'delete' ? '已删除记忆' : '已保存至 ' + destination)
        timer.current = window.setTimeout(apply, change.action === 'commit' ? 850 : 380)
      } else apply()
    } catch (cause) {
      if (token !== generation.current) return
      const message = cause instanceof Error ? cause.message : '操作失败，请重试。'
      setError({ action: change.action, message })
      finish()
    }
  }

  if (load === 'denied') return null
  const unavailable = load === 'failed' && !snapshot.cards.length
  const failed = error?.action === 'commit'
  const blocked = busy || draft.edit !== undefined || !!draft.comment?.trim()
    || (card?.rewrite && (!card.selected || draft.comment !== undefined))
  const arrows = !archive && pending.length > 1
  return <>
    <div className={css.dock}>
      <button type="button" className={css.trigger} aria-haspopup="dialog" aria-expanded={page !== 'closed'}
        disabled={!!busy || load === 'loading'} data-empty={!pending.length && !unavailable}
        onClick={() => {
          if (unavailable) setRetry(value => value + 1)
          else {
            setCompleted(false)
            navigate('pending')
          }
        }}>
        <Bookmark />
        {pending.length ? '待确认 ' + pending.length + ' 条' : unavailable ? '重试加载记忆' : '记忆确认'}
        <Up size={14} />
      </button>
    </div>
    {page !== 'closed' && <Modal titleId={titleId} close={() => navigate('closed')} flip={flip}>
      {arrows && <button type="button" aria-label="上一张" className={css.prev} disabled={!!busy} onClick={() => flip(-1)}><Left size={20} /></button>}
      <section className={css.panel}>
        <header className={css.header}>
          <span className={css.mark}><Bookmark /></span>
          <h2 id={titleId}>{title}</h2>
          {!archive && card && <span className={css.index} aria-live="polite">{index + 1} / {pending.length}</span>}
          <button type="button" className={css.plain} disabled={!!busy} onClick={() => navigate(archive ? 'pending' : 'ignored')}>
            {archive ? <><Left size={16} />返回待确认</> : <><Archive size={16} />已忽略</>}
          </button>
          <button type="button" className={css.plain} aria-label="关闭" onClick={() => navigate('closed')}><Close size={18} /></button>
        </header>
        {archive ? !ignored.length ? <div className={css.empty}>还没有忽略的记忆</div> : <div className={css.scroll}>
          {ignored.map(item => <div key={item.id} className={css.ignored}>
            <div><p>{item.selected === 'rewrite' ? item.rewrite : item.body}</p>
              <span>{item.kind === 'replace' ? '替换 · ' : item.kind === 'delete' ? '删除 · ' : ''}{scopeName(item, snapshot.workspaces)}</span>
            </div>
            <button type="button" disabled={!!busy} onClick={() => void change(item, { action: 'restore' })}>找回</button>
          </div>)}
        </div> : !card ? <div className={css.empty}>
          <span><Check size={30} /></span>
          <strong>{completed ? '已处理全部卡片' : unavailable ? '暂时无法加载记忆' : '暂无待确认的记忆'}</strong>
          <button type="button" className={css.primary} onClick={() => navigate('closed')}>回到对话</button>
        </div> : <CardBody key={card.id} card={card} workspaces={snapshot.workspaces} draft={draft}
          update={next => update(card, next)} busy={busy} change={change} />}
        {error && <div role="alert" className={css.error}>
          {failed && '保存失败，改动已保留。'}{error.message}
        </div>}
        {(notice || busy === 'comment') && <div role="status" className={css.notice}>{notice || 'AI 正在修改…'}</div>}
        {!archive && card && <footer className={css.actions}>
          <button type="button" disabled={!!busy || draft.edit !== undefined} onClick={() => void change(card, { action: 'ignore' })}>
            {card.kind === 'add' ? '不记' : '保留原记忆'}
          </button>
          <button type="button" disabled={!!blocked} className={card.kind === 'delete' ? css.danger : css.primary}
            onClick={() => void change(card, { action: 'commit', kind: card.kind })}>
            {card.kind === 'delete' ? <Trash size={18} /> : <Check size={18} />}
            {card.kind === 'delete' ? '确认删除' : card.kind === 'replace' ? '确认替换' : failed ? '重试' : '记住'}
          </button>
        </footer>}
      </section>
      {arrows && <button type="button" aria-label="下一张" className={css.next} disabled={!!busy} onClick={() => flip(1)}><Right size={20} /></button>}
    </Modal>}
  </>
}

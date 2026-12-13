import { useCallback, useEffect, useMemo, useState, type JSX } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { type ClientConnectionHandle, type MnemonReconcileOperation, type MnemonReviewEntry, type MnemonReviewLedgerView, type MnemonReviewStatus } from '../host/protocol.ts'
import { MnemonClient } from './api.ts'
import { Reveal } from './feedback.tsx'
import { MNEMON_LOCALE_IDS, resolveMnemonLocale, translateFor, type MnemonTranslate } from './locales.ts'
import { MnemonDialog } from './MnemonDialog.tsx'
import css from './MnemonSettingsCard.module.css'
import { message, useLocale, useLocalePreference } from './page-kit.tsx'
import review from './MnemonReviewSection.module.css'
import { SettingRow } from './settings-controls.tsx'

export interface MnemonReviewSectionProps {
  client?: MnemonClient
  connection?: ClientConnectionHandle
  sessionId?: string
  workspaceId?: string
  disabled: boolean
  onApplied?: () => void
  t: MnemonTranslate
}

export const STATUS_KEY: Record<MnemonReviewStatus, 'review.statusPending' | 'review.statusAccepted' | 'review.statusRejected'> = {
  pending: 'review.statusPending',
  accepted: 'review.statusAccepted',
  rejected: 'review.statusRejected',
}

export const STATUS_TONE: Record<MnemonReviewStatus, 'warning' | 'success' | 'quiet'> = {
  pending: 'warning',
  accepted: 'success',
  rejected: 'quiet',
}

const actions = {
  zh: { add: '记住', replace: '确认替换', remove: '确认删除', archive: '归档', before: '原文', after: '新内容' },
  en: { add: 'Remember', replace: 'Confirm replacement', remove: 'Confirm deletion', archive: 'Archive', before: 'Original', after: 'Proposed' },
  ja: { add: '記憶する', replace: '置換を確定', remove: '削除を確定', archive: 'アーカイブ', before: '元の内容', after: '変更案' },
  es: { add: 'Recordar', replace: 'Confirmar sustitución', remove: 'Confirmar eliminación', archive: 'Archivar', before: 'Original', after: 'Propuesta' },
  fr: { add: 'Mémoriser', replace: 'Confirmer le remplacement', remove: 'Confirmer la suppression', archive: 'Archiver', before: 'Original', after: 'Proposition' },
  de: { add: 'Merken', replace: 'Ersetzen bestätigen', remove: 'Löschen bestätigen', archive: 'Archivieren', before: 'Original', after: 'Vorschlag' },
  ru: { add: 'Запомнить', replace: 'Подтвердить замену', remove: 'Подтвердить удаление', archive: 'В архив', before: 'Исходный текст', after: 'Предложение' },
  pt: { add: 'Lembrar', replace: 'Confirmar substituição', remove: 'Confirmar exclusão', archive: 'Arquivar', before: 'Original', after: 'Proposta' },
}

function targetName(t: MnemonTranslate, target: 'memory' | 'user'): string {
  return target === 'user' ? t('review.targetUser') : t('review.targetMemory')
}

export function operationText(t: MnemonTranslate, operation: MnemonReconcileOperation): string {
  switch (operation.kind) {
    case 'runtime-add': return t('review.opAdd', { target: targetName(t, operation.target), content: operation.content })
    case 'runtime-replace': return t('review.opReplace', { target: targetName(t, operation.target), from: operation.oldText, to: operation.content })
    case 'runtime-remove': return t('review.opRemove', { target: targetName(t, operation.target), text: operation.oldText })
    case 'document-archive': return t('review.opArchive', { id: operation.documentId })
  }
}

function stamp(value: string): string {
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString()
}

export function MnemonReviewSection(props: MnemonReviewSectionProps): JSX.Element {
  const { t } = props
  const preference = useLocalePreference(useLocale())
  const labels = actions[MNEMON_LOCALE_IDS.find(id => translateFor(id) === t) ?? resolveMnemonLocale(preference)]
  const client = useMemo(
    () => props.client ?? (props.connection === undefined ? null : new MnemonClient(props.connection, props.sessionId, props.workspaceId)),
    [props.client, props.connection, props.sessionId, props.workspaceId],
  )
  const [ledger, setLedger] = useState<MnemonReviewLedgerView | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [opinion, setOpinion] = useState('')
  const [guidance, setGuidance] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)

  const refresh = useCallback(async (): Promise<void> => {
    if (client === null) return
    setLedger(await client.reviewLedger())
  }, [client])

  useEffect(() => {
    if (client === null) return
    let active = true
    client.reviewLedger()
      .then(value => { if (active) setLedger(value) })
      .catch(reason => { if (active) setFailed(t('review.failed', { error: message(reason) })) })
    return () => { active = false }
  }, [client, t])

  const submit = (id: string, work: (api: MnemonClient) => Promise<unknown>, failure = 'review.failed'): void => {
    if (client === null) return
    setBusy(id)
    setFailed(null)
    setNotice(null)
    void work(client).then(refresh).catch(reason => setFailed(t(failure, { error: message(reason) }))).finally(() => setBusy(null))
  }

  const runReconcile = (): void => {
    if (client === null) return
    setBusy('reconcile')
    setFailed(null)
    setNotice(null)
    void client.reconcile(guidance)
      .then(async result => {
        const parts = [result.action === 'planned' ? t('review.planned', { operations: result.operations }) : t('review.none')]
        if (result.guided === true) parts.push(t('review.guided'))
        if (result.remoteEntries !== undefined && result.remoteEntries > 0) parts.push(t('review.remoteEntries', { count: result.remoteEntries }))
        setNotice(parts.join(' '))
        setLedger(await client.reviewLedger())
      })
      .catch(reason => setFailed(t('review.failed', { error: message(reason) })))
      .finally(() => setBusy(null))
  }

  const leaveOpinion = (id: string): void => {
    const text = opinion.trim()
    if (text === '') return
    submit(id, api => api.reviewOpinion(id, text).then(() => {
      setOpinion('')
      setNotice(t('review.opinionAdded'))
    }))
  }

  const apply = (entry: MnemonReviewEntry, index: number): void => {
    if (busy !== null || props.disabled || entry.status !== 'accepted' || entry.appliedOperations?.includes(index)) return
    submit(entry.id + '#' + index, async api => {
      const result = await api.applyReview(entry.id, [index])
      setLedger(previous => previous && { ...previous, entries: previous.entries.map(item => item.id === entry.id ? result.entry : item) })
      if (result.applied > 0) {
        setNotice(t('review.applied', { count: result.applied }))
        props.onApplied?.()
      } else if (result.failures.length) {
        setFailed(t('review.applyFailed', { error: result.failures.join(' ') }))
      }
    }, 'review.applyFailed')
  }

  const entries = ledger?.entries ?? []
  const finished = (entry: MnemonReviewEntry): boolean => (entry.appliedOperations ?? []).length >= entry.operations.length
  const history: MnemonReviewEntry[] = []
  const current: MnemonReviewEntry[] = []
  for (const entry of entries) {
    if (entry.status === 'accepted' && (finished(entry) || (entry.appliedAt !== undefined && entry.appliedOperations === undefined))) {
      history.push(entry)
    } else {
      current.push(entry)
    }
  }
  const pending = current.reduce((count, entry) => entry.status === 'rejected' ? count
    : count + entry.operations.length - (entry.appliedOperations?.length ?? 0), 0)
  const renderEntry = (entry: MnemonReviewEntry): JSX.Element => {
    const open = openId === entry.id
    const appliedCount = entry.appliedOperations?.length ?? 0
    const appliedSet = open ? new Set(entry.appliedOperations) : undefined
    const complete = entry.appliedAt !== undefined && entry.appliedOperations === undefined || finished(entry)
    return <div key={entry.id} className={css.reviewEntry} data-status={entry.status}>
      <header>
        <div className={css.reviewTitle}>
          <strong>{entry.title}</strong>
          <Tag tone={STATUS_TONE[entry.status]}>{t(STATUS_KEY[entry.status])}</Tag>
        </div>
        <div className={css.rowActions}>
          <Button variant="ghost" size="sm" onClick={() => { setOpenId(open ? null : entry.id) }}>{open ? t('review.collapse') : t('review.expand')}</Button>
          {entry.status === 'pending' && <>
            <Button variant="outline" size="sm" disabled={busy !== null}
              onClick={() => { setOpenId(entry.id); submit(entry.id, api => api.decideReview(entry.id, 'accepted')) }}>{t('review.accept')}</Button>
            <Button variant="ghost" size="sm" disabled={busy !== null}
              onClick={() => { submit(entry.id, api => api.decideReview(entry.id, 'rejected')) }}>{t('review.reject')}</Button>
          </>}
          {entry.status !== 'pending' && !complete && appliedCount === 0 && <Button variant="ghost" size="sm" disabled={busy !== null}
            onClick={() => { submit(entry.id, api => api.reopenReview(entry.id)) }}>{t('review.reopen')}</Button>}
        </div>
      </header>
      <small>{t('review.meta', { count: entry.operations.length, machine: entry.machine.label, time: stamp(entry.createdAt) })}</small>
      {entry.foreignMachines.length > 0 && <small>{t('review.foreign', { machines: entry.foreignMachines.join(', ') })}</small>}
      {entry.appliedAt !== undefined && <small className={css.syncSuccess}>{t('review.appliedAt', { time: stamp(entry.appliedAt) })}</small>}
      {appliedCount > 0 && <small>{t('review.appliedCount', { count: appliedCount, total: entry.operations.length })}</small>}
      {entry.failure !== undefined && <p className={css.error} role="alert">{t('review.applyFailed', { error: entry.failure })}</p>}
      {entry.status === 'rejected' && <small>{t('review.rejectedHint')}</small>}
      <Reveal>{open && <div className={css.reviewDetails}>
        <p>{entry.summary}</p>
        <ol className={css.reviewOperations}>
          {entry.operations.map((operation, index) => {
            const isApplied = complete || appliedSet!.has(index)
            const action = operation.kind === 'runtime-add' ? labels.add : operation.kind === 'runtime-replace' ? labels.replace
              : operation.kind === 'runtime-remove' ? labels.remove : labels.archive
            return <li key={index} data-applied={isApplied} className={review.operation}>
              {operation.kind === 'runtime-replace' ? <>
                <small>{targetName(t, operation.target)}</small>
                <div className={review.compare}>
                  <div><small>{labels.before}</small><span>{operation.oldText}</span></div>
                  <div><small>{labels.after}</small><span>{operation.content}</span></div>
                </div>
              </> : <span>{operationText(t, operation)}</span>}
              {'branches' in operation && operation.branches?.length ? <small>{operation.branches.join(', ')}</small> : null}
              <small>{operation.reason}</small>
              {!isApplied && entry.status === 'accepted' &&
                <Button variant={operation.kind === 'runtime-remove' ? 'outline' : 'primary'} size="sm"
                  disabled={busy !== null || props.disabled} onClick={() => apply(entry, index)}>
                  {busy === entry.id + '#' + index ? t('review.applying') : action}
                </Button>}
            </li>
          })}
        </ol>
        <div className={css.reviewOpinions}>
          <strong>{t('review.opinions')}</strong>
          {entry.opinions.length === 0
            ? <small>{t('review.noOpinions')}</small>
            : entry.opinions.map(item => <div key={item.id}>
                <strong>{item.author === 'agent' ? t('review.authorAgent') : t('review.authorUser')}</strong>
                <span>{item.text}</span>
              </div>)}
        </div>
        <div className={css.reviewOpinionForm}>
          <input type="text" value={opinion} placeholder={t('review.opinionPlaceholder')} aria-label={t('review.opinions')}
            disabled={busy !== null} onChange={event => setOpinion(event.target.value)} />
          <Button variant="outline" size="sm" disabled={busy !== null || opinion.trim() === ''}
            onClick={() => { leaveOpinion(entry.id) }}>{t('review.opinionSend')}</Button>
        </div>
      </div>}</Reveal>
    </div>
  }

  return <div className={css.syncRow} role="group" aria-labelledby="mnemon-review-heading">
    <SettingRow title={t('config.reconcileTitle')} titleId="mnemon-review-heading" hint={t('config.reconcileDescription')}>
      <div className={css.rowActions}>
        <Button variant="outline" size="sm" disabled={props.disabled || client === null || busy !== null}
          onClick={runReconcile}>{busy === 'reconcile' ? t('review.reconciling') : t('review.reconcile')}</Button>
        <Button variant="ghost" size="sm" disabled={client === null || busy !== null}
          onClick={() => { submit('load', refresh) }}>{t('review.refresh')}</Button>
      </div>
    </SettingRow>
    <div className={css.reviewGuidance}>
      <label htmlFor="mnemon-review-guidance">{t('review.guidanceLabel')}</label>
      <input id="mnemon-review-guidance" type="text" value={guidance} placeholder={t('review.guidancePlaceholder')}
        disabled={busy !== null} onChange={event => setGuidance(event.target.value)} />
      <small>{t('review.guidanceHint')}</small>
    </div>
    <div className={css.syncState} aria-live="polite">
      <span>{pending === 0 ? t('review.empty') : t('review.pending', { count: pending })}</span>
    </div>
    <Reveal>{failed !== null && <p className={css.error} role="alert">{failed}</p>}</Reveal>
    <Reveal>{notice !== null && <p className={css.syncSuccess} role="status">{notice}</p>}</Reveal>
    {history.length > 0 && <div className={css.rowActions}>
      <Button variant="ghost" size="sm" onClick={() => { setHistoryOpen(true) }}>
        {t('review.history', { count: history.length })}</Button>
    </div>}
    {current.length > 0 && <div className={css.reviewList}>{current.map(renderEntry)}</div>}
    {historyOpen && <MnemonDialog title={t('review.historyTitle')} closeLabel={t('common.close')} busy={busy !== null}
      onClose={() => { setHistoryOpen(false) }}>
      <div className={css.syncDialogBody}>
        <small>{t('review.historyHint')}</small>
        {history.length === 0
          ? <small>{t('review.historyEmpty')}</small>
          : <div className={css.reviewList}>{history.map(renderEntry)}</div>}
      </div>
    </MnemonDialog>}
  </div>
}

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryConfirmationDock } from '../src/client/MemoryConfirmationDock.tsx'
import type { ConfirmationCard, ConfirmationRequest, ConfirmationSnapshot } from '../src/confirmation-contract.ts'
import { MNEMON_REVIEW_CHANNEL, type ClientConnectionHandle } from '../src/host/protocol.ts'

afterEach(() => { cleanup(); vi.useRealTimers() })

const base: ConfirmationCard = {
  id: 'first', version: 1, kind: 'add', status: 'pending', createdAt: '2026-12-10',
  workspaceId: '/project', body: '周报先写结论。', inferred: true,
  evidence: [
    { sessionId: 'one', title: '周报排版', quote: '先说结果。' },
    { sessionId: 'two', title: '交付流程', quote: '再写证据。' },
  ],
}
const second: ConfirmationCard = { ...base, id: 'second', body: '标明来源。', inferred: false }
const workspaces = [{ id: '/project', name: '设计项目' }, { id: '/other', name: '其他项目' }]

function setup(...cards: ConfirmationCard[]) {
  const requests: ConfirmationRequest[] = []
  const call = vi.fn(async (_channel: string, _endpoint: string, payload: { request: ConfirmationRequest }) => {
    const request = payload.request
    requests.push(request)
    if (request.action !== 'list') {
      const item = cards.find(card => card.id === request.id && card.version === request.version)
      if (!item) throw new Error('过期版本')
      const next = { ...item, version: item.version + 1 }
      switch (request.action) {
        case 'edit': next.body = request.body; break
        case 'scope': next.workspaceId = request.workspaceId; break
        case 'comment': next.comment = request.comment; next.rewrite = '仅在正式交付时，周报先写结论。'; break
        case 'select': next.selected = request.selected; break
        case 'ignore': next.status = 'ignored'; break
        case 'restore': next.status = 'pending'; break
      }
      cards = request.action === 'commit' ? cards.filter(card => card !== item) : cards.map(card => card === item ? next : card)
    }
    const value: ConfirmationSnapshot = { cards, workspaces, savedTo: '所有项目' }
    return { ok: true, value }
  })
  const connection = { isLoopback: true, rpc: { call } } as unknown as ClientConnectionHandle
  const view = render(<MemoryConfirmationDock connection={connection} sessionId="one" />)
  return { ...view, connection, call, requests }
}

function button(name: string): HTMLButtonElement {
  return screen.getByRole('button', { name })
}
async function open(count = 1) {
  fireEvent.click(await screen.findByRole('button', { name: '待确认 ' + count + ' 条' }))
  return screen.getByRole('dialog')
}

describe('global memory confirmations', () => {
  it('keeps global cards across chat switches, reads sources and browses without writing', async () => {
    const { call, requests, rerender, connection } = setup(base, second)
    const dialog = await open(2)
    expect(call).toHaveBeenCalledWith(MNEMON_REVIEW_CHANNEL, 'confirmation', { request: { action: 'list' }, sessionId: 'one' })
    expect(screen.getByText('推测')).toBeDefined()
    fireEvent.click(button('来自 2 段对话'))
    expect(screen.getByText('先说结果。')).toBeDefined()
    expect(screen.getByText('交付流程')).toBeDefined()
    fireEvent.keyDown(dialog, { key: 'ArrowRight' })
    expect(screen.getByText(second.body)).toBeDefined()
    fireEvent.click(button('上一张'))
    expect(screen.getByText(base.body)).toBeDefined()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    rerender(<MemoryConfirmationDock connection={connection} sessionId="two" />)
    await open(2)
    expect(call).toHaveBeenLastCalledWith(MNEMON_REVIEW_CHANNEL, 'confirmation', { request: { action: 'list' }, sessionId: 'two' })
    expect(requests.every(req => req.action === 'list')).toBe(true)
  })

  it('edits only the draft, changes scope and requires a separate version choice and commit', async () => {
    const { requests } = setup(base, second)
    await open(2)
    fireEvent.click(button('编辑'))
    const editor = screen.getByLabelText('编辑记忆正文')
    fireEvent.change(editor, { target: { value: '周报里先给结果。' } })
    expect(button('记住').disabled).toBe(true)
    fireEvent.click(button('完成编辑'))
    await screen.findByText('周报里先给结果。')
    fireEvent.change(screen.getByLabelText('适用范围'), { target: { value: '' } })
    await screen.findByText('所有项目', { selector: 'span' })
    const input = screen.getByLabelText('评论，让 AI 修改')
    fireEvent.change(input, { target: { value: '只在正式交付时' } })
    expect(button('记住').disabled).toBe(true)
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent.click(button('提交评论'))
    const choice = await screen.findByRole('radio', { name: /AI 改稿/ })
    expect(screen.getByRole('radio', { name: /原稿/ })).toBeDefined()
    expect(button('记住').disabled).toBe(true)
    fireEvent.click(choice)
    await waitFor(() => expect(button('记住').disabled).toBe(false))
    expect(requests.map(req => req.action)).toEqual(['list', 'edit', 'scope', 'comment', 'select'])
    vi.useFakeTimers()
    await act(async () => { fireEvent.click(button('记住')); fireEvent.click(button('记住')) })
    expect(requests.slice(5)).toEqual([{ id: base.id, version: 5, action: 'commit', kind: 'add' }])
    expect(screen.getByRole('status').textContent).toContain('所有项目')
    expect(button('记住').disabled).toBe(true)
    act(() => { vi.advanceTimersByTime(1000) })
    expect(screen.getByText(second.body)).toBeDefined()
  })

  it('retains edits and retries only the failed card at the same version', async () => {
    const { call } = setup(base)
    await open()
    fireEvent.click(button('编辑'))
    fireEvent.change(screen.getByLabelText('编辑记忆正文'), { target: { value: '每周五写。' } })
    fireEvent.click(button('完成编辑'))
    await screen.findByText('每周五写。')
    call.mockRejectedValueOnce(new Error('无法写入'))
    fireEvent.click(button('记住'))
    expect((await screen.findByRole('alert')).textContent).toContain('无法写入')
    expect(screen.getByText('每周五写。')).toBeDefined()
    vi.useFakeTimers()
    await act(async () => { fireEvent.click(button('重试')) })
    expect(call.mock.calls.at(-1)).toEqual(call.mock.calls.at(-2))
    act(() => { vi.advanceTimersByTime(1000) })
    expect(screen.getByText('已处理全部卡片')).toBeDefined()
  })

  it('can recover the last ignored item after closing, without a write to memory', async () => {
    const { requests } = setup(base)
    await open()
    vi.useFakeTimers()
    await act(async () => { fireEvent.click(button('不记')) })
    act(() => { vi.advanceTimersByTime(500) })
    await act(async () => { fireEvent.click(button('关闭')) })
    fireEvent.click(button('记忆确认'))
    expect(screen.getByText('暂无待确认的记忆')).toBeDefined()
    fireEvent.click(button('已忽略'))
    await act(async () => { fireEvent.click(button('找回')) })
    expect(screen.getByText(base.body)).toBeDefined()
    expect(requests.map(req => req.action)).toEqual(['list', 'ignore', 'list', 'restore'])
  })

  it('requires separate operation-specific confirmations for replacement and deletion', async () => {
    const { requests } = setup({ ...base, kind: 'replace', previous: '旧内容' }, { ...second, kind: 'delete' })
    await open(2)
    expect(screen.getByText('旧内容')).toBeDefined()
    expect(screen.getByText(base.body)).toBeDefined()
    expect(screen.queryByRole('button', { name: '记住' })).toBeNull()
    vi.useFakeTimers()
    await act(async () => { fireEvent.click(button('确认替换')) })
    act(() => { vi.advanceTimersByTime(1000) })
    expect(screen.getByText('确认删除后，AI 将不再使用这条记忆。')).toBeDefined()
    await act(async () => { fireEvent.click(button('确认删除')) })
    expect(requests.slice(1)).toEqual([
      { action: 'commit', kind: 'replace', id: base.id, version: 1 },
      { action: 'commit', kind: 'delete', id: second.id, version: 1 },
    ])
  })

  it('keeps an empty queue discoverable before and after opening a session, without creating a draft', async () => {
    const { connection, requests, rerender } = setup()
    await act(async () => { rerender(<MemoryConfirmationDock connection={connection} />) })
    fireEvent.click(button('记忆确认'))
    expect(screen.getByText('暂无待确认的记忆')).toBeDefined()
    expect(screen.queryByText('已处理全部卡片')).toBeNull()
    fireEvent.click(button('回到对话'))
    await act(async () => { rerender(<MemoryConfirmationDock connection={connection} sessionId="two" />) })
    expect(button('记忆确认').disabled).toBe(false)
    expect(requests.every(r => r.action === 'list')).toBe(true)
  })

  it('can receive the first pending item while the empty panel is open', async () => {
    const { call } = setup()
    await act(async () => {})
    fireEvent.click(button('记忆确认'))
    call.mockResolvedValueOnce({ ok: true, value: { cards: [base], workspaces } })
    fireEvent.focus(window)
    expect(await screen.findByText(base.body)).toBeDefined()
    expect(screen.queryByText('暂无待确认的记忆')).toBeNull()
  })

  it('refreshes an empty dock on focus and removes listeners when the slot unmounts', async () => {
    const { call, unmount } = setup()
    await act(async () => {})
    expect(button('记忆确认').disabled).toBe(false)
    call.mockResolvedValueOnce({ ok: true, value: { cards: [base], workspaces } })
    fireEvent.focus(window)
    await screen.findByRole('button', { name: '待确认 1 条' })
    unmount()
    fireEvent.focus(window)
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('refreshes after a burst of conversation activity and never changes cards during review', async () => {
    vi.useFakeTimers()
    const { call, connection, rerender } = setup()
    let notify: (() => void) | undefined
    const unsubscribe = vi.fn()
    const sessions = { subscribe(listener: () => void) { notify = listener; return unsubscribe } }
    await act(async () => {
      rerender(<MemoryConfirmationDock connection={connection} sessionId="one" sessions={sessions} />)
    })
    expect(button('记忆确认').disabled).toBe(false)
    call.mockClear()
    call.mockResolvedValue({ ok: true, value: { cards: [base], workspaces } })
    notify!()
    notify!()
    await act(async () => { vi.advanceTimersByTime(700) })
    expect(call).toHaveBeenCalledTimes(1)
    fireEvent.click(button('待确认 1 条'))
    expect(unsubscribe).toHaveBeenCalledOnce()
    await act(async () => { vi.advanceTimersByTime(30000) })
    expect(call).toHaveBeenCalledTimes(1)
    expect(screen.getByText(base.body)).toBeDefined()
  })
})

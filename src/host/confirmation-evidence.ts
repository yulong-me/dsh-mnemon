import type { HostAgent, HostSession } from './dsh.ts'
import { findSessionEvent } from './session-events.ts'
import { isMnemonMessageSource } from './plugin-message.ts'
import type { ConfirmationEvidence } from '../confirmation-contract.ts'

export interface UserEvidence {
  text: string
  id: string
  current: boolean
}

/** Only the last real user message in the current turn can authorize a new entry.
 * A task, a transcript, an earlier turn and a model-supplied source field cannot. */
export function lastUserEvidence(session: HostSession): UserEvidence | undefined {
  const nodes = session.surface.nodes
  let current = true
  const lastEnd = findSessionEvent(session, event => event.type === 'turn/end')?.seq ?? -1
  for (let i = nodes.length - 1; i >= 0 && i >= nodes.length - 256; i--) {
    const seq = nodes[i]!
    const event = session.eventAt(seq)
    if (!event) continue
    if (seq <= lastEnd) current = false
    if (event.type !== 'user/message') continue
    const data = event.data
    // DSH appends the environment and memory snapshot as user/message events
    // after the user's input. They neither grant approval nor override it.
    const source = data.source as { kind?: string } | undefined
    if (source?.kind === 'runtime-context' || isMnemonMessageSource(source)) continue
    if (source?.kind !== 'user') { current = false; continue }
    if (!Array.isArray(data.content)) return undefined
    const text = data.content.filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text as string).join('\n').trim()
    return text ? { text, id: String(data.id ?? seq), current } : undefined
  }
  return undefined
}

function normalized(value: string) {
  return value.normalize('NFC').trim().replace(/[。.!！]+$/u, '').replace(/\s+/gu, ' ')
}

export function explicitlyRequested(message: UserEvidence | undefined, body: string): boolean {
  if (!message?.current || !body.trim()) return false
  const match = message.text.match(/^(?:(?:请|麻烦)(?:你)?\s*)?(?:帮我)?(?:记住|记下来|记下|保存到记忆|写入记忆|please\s+remember\b|remember\b)(?:一下)?[\s,，:：、]+([\s\S]+)$/iu)
    ?? message.text.match(/^(?:请|请你|帮我)?记住((?!吗|了|没|的|这个问题|这句话的意思)[\u3400-\u9fff][\s\S]+)$/u)
  if (!match || /[？?]|(?:不用|不要|别|无需|不必)(?:再)?(?:保存|记|写入|记录)|\b(?:do not|don't|never) (?:save|remember)\b/iu.test(message.text)) return false
  // Matching the entire object of "remember" prevents an unrelated or augmented
  // model proposal from borrowing the user's approval.
  return normalized(match[1]!) === normalized(body)
}

export function evidenceFor(owner: HostAgent, message: UserEvidence | undefined): ConfirmationEvidence {
  const quote = message?.text.replace(/\s+/gu, ' ').trim() ?? ''
  return { sessionId: owner.id, title: '对话 · ' + owner.id.slice(0, 12), quote: quote.length > 260 ? quote.slice(0, 259) + '…' : quote }
}

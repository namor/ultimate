import { AssistantEntry, ToolResultEntry } from '@earendil-works/pi-durable'
import type { ConversationId, Tx } from '@earendil-works/pi-durable'
import { parseEntryId } from '../../lib/ids.ts'

function isEntryId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function observationId(text: string, tree: string) {
  const lines = text.trimEnd().split(/\r?\n/)
  const closing = lines.pop()
  const opening = lines.findLastIndex((line) => line.startsWith('```'))
  if (closing !== '```' || lines[opening]?.trimEnd() !== '```json')
    throw new Error('The reviewer answer must end with a fenced JSON acceptance receipt')
  let receipt: unknown
  try {
    receipt = JSON.parse(lines.slice(opening + 1).join('\n'))
  } catch {
    throw new Error('Invalid JSON acceptance receipt')
  }
  if (
    !receipt ||
    typeof receipt !== 'object' ||
    !('verdict' in receipt) ||
    receipt.verdict !== 'approved' ||
    !('check' in receipt) ||
    typeof receipt.check !== 'string' ||
    !receipt.check.trim() ||
    !('observation' in receipt) ||
    !isEntryId(receipt.observation)
  )
    throw new Error('Expected an approved acceptance receipt with a check and observation entry ID')
  if (!('tree' in receipt) || receipt.tree !== tree)
    throw new Error('Acceptance receipt does not cover the candidate tree')
  return parseEntryId(receipt.observation)
}

export async function acceptanceReceipt(
  tx: Tx,
  submitter: ConversationId,
  answer: number,
  tree: string,
) {
  if (!isEntryId(answer)) throw new Error('acceptanceReview must be a reviewer answer entry ID')
  const acceptanceReview = parseEntryId(answer)
  const entry = await tx.entry(AssistantEntry, acceptanceReview)
  const message = entry?.model?.[0]
  if (!entry || message?.role !== 'assistant' || message.stopReason !== 'stop')
    throw new Error('acceptanceReview must identify a completed reviewer answer')
  const reviewer = await tx.conversation(entry.conversationId)
  if (reviewer?.owner?.conversationId !== submitter || reviewer.parent)
    throw new Error(
      'The reviewer must be a direct, non-forked child of the submitting conversation',
    )
  const text = message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')
  const observation = await tx.entry(ToolResultEntry, observationId(text, tree))
  const result = observation?.model?.[0]
  if (
    !observation ||
    observation.id >= acceptanceReview ||
    (observation.conversationId !== submitter && observation.conversationId !== reviewer.id) ||
    result?.role !== 'toolResult' ||
    result.isError
  )
    throw new Error(
      'Acceptance receipt must cite an earlier successful tool result from the submitter or reviewer',
    )
  return { acceptanceReview, review: `#${reviewer.id}/${acceptanceReview}` }
}

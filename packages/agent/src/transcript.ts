import type { Message } from './types'

export const STOPPED_TOOL_RESULT = 'Stopped before the tool returned a result.'

/**
 * Answer every assistant tool call that has no tool result yet. Model APIs reject a transcript
 * whose tool calls are left unanswered, so a stopped turn closes them before the next turn. Each
 * closing result goes directly after the call it answers, as `insertToolResult` places one, so a
 * message that arrived while the call was open stays behind it.
 */
export function closeOpenToolCalls(lines: readonly Message[]): Message[] {
  const answered = new Set(lines.flatMap((line) => (line.toolCallId ? [line.toolCallId] : [])))

  const open = lines.flatMap((line) =>
    line.role === 'assistant'
      ? (line.toolCalls ?? []).filter((call) => !answered.has(call.id))
      : [],
  )

  return open.reduce<Message[]>(
    (closed, call) =>
      insertToolResult(closed, {
        role: 'tool',
        content: STOPPED_TOOL_RESULT,
        toolCallId: call.id,
        name: call.name,
      }),
    [...lines],
  )
}

/**
 * Take out the last line when it is an assistant reply with nothing in it, which is what a model
 * cut off while it was still thinking leaves. Model APIs refuse a message with no content.
 */
export function dropEmptyReply(lines: readonly Message[]): Message[] {
  const last = lines.at(-1)

  return last?.role === 'assistant' &&
    last.content.trim() === '' &&
    (last.toolCalls ?? []).length === 0
    ? lines.slice(0, -1)
    : [...lines]
}

/**
 * Add a tool result directly after the assistant line that made the call, behind any results
 * already there. A user message can arrive while the call is open (a non-interrupt steer); model
 * APIs reject a transcript where that message sits between a tool call and its result, so the
 * result goes ahead of it. A result with no open call (unknown or already answered) is appended.
 */
export function insertToolResult(lines: readonly Message[], result: Message): Message[] {
  const callId = result.toolCallId
  const answered = lines.some((line) => line.role === 'tool' && line.toolCallId === callId)

  const callIndex = answered
    ? -1
    : lines.findLastIndex(
        (line) => line.role === 'assistant' && line.toolCalls?.some((call) => call.id === callId),
      )

  if (callIndex === -1) {
    return [...lines, result]
  }

  let index = callIndex + 1

  while (lines[index]?.role === 'tool') {
    index += 1
  }

  return [...lines.slice(0, index), result, ...lines.slice(index)]
}

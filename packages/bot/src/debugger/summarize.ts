import {
  jsonFields,
  jsonNumberText,
  jsonText,
  type DebuggerEvent,
  type EventSummary,
} from '@looms/debugger'

export function summarizeBotEvent(event: DebuggerEvent): EventSummary | undefined {
  const payload = jsonFields(event.payload)

  switch (event.type) {
    case 'bot.message.received':
      return { title: 'message received', detail: clip(jsonText(payload.text)) }
    case 'bot.notification.received':
      return {
        title: `notification (${jsonText(payload.source) ?? 'external'})`,
        detail: clip(jsonText(payload.text)),
      }
    case 'bot.turn.started':
      return {
        title: `turn #${jsonNumberText(payload.turn) ?? '?'} started`,
        detail: jsonText(payload.runId),
      }
    case 'bot.turn.steered':
      return { title: 'turn steered', detail: jsonText(payload.messageId) }
    case 'bot.turn.silenced':
      return { title: 'turn marked silent', detail: jsonText(payload.reason) }
    case 'bot.turn.cancel.requested':
      return { title: 'turn cancel requested', detail: jsonText(payload.reason) }
    case 'bot.turn.settled':
      return {
        title: `turn #${jsonNumberText(payload.turn) ?? '?'} ${jsonText(payload.status) ?? 'settled'}`,
        detail: jsonText(payload.error) ?? jsonText(payload.runId),
      }
    case 'bot.memory.consolidated':
      return {
        title: `memory consolidated (turn #${jsonNumberText(payload.turn) ?? '?'})`,
      }
    case 'bot.memory.failed':
      return { title: 'memory consolidation failed', detail: jsonText(payload.error) }
    case 'bot.memory.remembered':
      return { title: 'memory saved' }
    case 'bot.memory.recalled':
      return { title: 'memory recalled' }
    case 'bot.memory.forgotten':
      return { title: 'memory forgotten', detail: jsonText(payload.id) }
    case 'bot.delegation.requested':
      return {
        title: `delegation requested (${jsonText(payload.kind) ?? 'work'})`,
        detail: jsonText(payload.title),
      }
    case 'bot.delegation.started':
      return {
        title: `delegation started (${jsonText(payload.kind) ?? 'work'})`,
        detail: jsonText(payload.ref),
      }
    case 'bot.delegation.updated':
      return {
        title: `delegation ${jsonText(payload.status) ?? 'updated'}`,
        detail: jsonText(payload.summary) ?? jsonText(payload.delegationId),
      }
    case 'bot.delegation.message.requested':
      return { title: 'delegation message requested', detail: jsonText(payload.delegationId) }
    case 'bot.delegation.messaged':
      return { title: 'delegation messaged', detail: jsonText(payload.delegationId) }
    case 'bot.delegation.cancel.requested':
      return { title: 'delegation cancel requested', detail: jsonText(payload.delegationId) }
    case 'bot.delegation.cancelled':
      return { title: 'delegation cancelled', detail: jsonText(payload.delegationId) }
    case 'bot.watch.scheduled':
      return { title: 'watch scheduled', detail: jsonText(payload.label) }
    case 'bot.watch.cancelled':
      return { title: 'watch cancelled', detail: jsonText(payload.watchId) }
    case 'bot.watch.fired':
      return { title: 'watch fired', detail: jsonText(payload.watchId) }
    case 'bot.tool.accepted':
      return { title: 'bot tool accepted', detail: jsonText(payload.callId) }
    case 'bot.tool.rejected':
      return {
        title: `bot tool rejected (${jsonText(payload.code) ?? 'error'})`,
        detail: jsonText(payload.error),
      }
    case 'bot.paused':
      return { title: 'bot paused' }
    case 'bot.resumed':
      return { title: 'bot resumed' }
    case 'bot.stopped':
      return { title: 'bot stopped' }
    case 'bot.restarted':
      return { title: 'bot restarted' }
    case 'bot.reconfigured':
      return { title: 'bot reconfigured', detail: jsonText(payload.revision) }
    case 'bot.halted':
      return { title: 'bot halted', detail: jsonText(payload.error) }
    default:
      return undefined
  }
}

function clip(value: string | undefined, max = 80): string | undefined {
  if (value === undefined) {
    return undefined
  }

  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

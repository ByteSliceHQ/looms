import { Predicate } from 'effect'

import { attachmentsFrom, type Attachment, type Message } from '@looms/agent'
import { isJsonObject, stringifyJson, type JsonObject, type JsonValue } from '@looms/core'
import { describeSpec } from '@looms/schedule'

import type { BotWatchSummary } from './definitions'
import type { DelegationRecord, DelegationSummary } from './delegations'
import type { BotTrigger } from './events'
import type { MemorySection } from './memory'
import { MAX_ATTACHMENTS } from './transcript'

export interface BuildTurnPromptInput {
  readonly botName: string
  readonly instructions: string | null
  readonly memorySections: readonly MemorySection[]
  readonly contextSections: readonly MemorySection[]
  readonly messageContext: JsonObject | null
  readonly availableDelegations: readonly DelegationSummary[]
  readonly delegations: readonly DelegationRecord[]
  readonly watches: readonly BotWatchSummary[]
  readonly triggers: readonly BotTrigger[]
  readonly silentAllowed: boolean
  readonly now: number
}

export interface BuiltTurnPrompt {
  readonly systemContext: string | null
  readonly prompt: string
  readonly attachments: readonly Attachment[]
}

function formatIso(ts: number): string {
  // oxlint-disable-next-line effecttsgo/global-date -- pure formatting of an already-resolved timestamp
  return new Date(ts).toISOString()
}

function formatContextObject(ctx: JsonObject): string {
  const entries = Object.entries(ctx)

  if (entries.length === 0) {
    return ''
  }

  return entries
    .map(([key, value]) => `- ${key}: ${Predicate.isString(value) ? value : stringifyJson(value)}`)
    .join('\n')
}

function formatDelegationsSection(
  available: readonly DelegationSummary[],
  active: readonly DelegationRecord[],
): MemorySection | null {
  if (available.length === 0 && active.length === 0) {
    return null
  }

  const lines: string[] = []

  if (available.length > 0) {
    lines.push('Available delegation kinds:')

    for (const item of available) {
      lines.push(`- ${item.kind}: ${item.description}`)
    }
  }

  if (active.length > 0) {
    if (lines.length > 0) {
      lines.push('')
    }

    lines.push('Tracked delegations:')

    for (const item of active) {
      const refPart = item.ref ? ` ref=${item.ref}` : ''
      const summaryPart = item.summary ? ` — ${item.summary}` : ''
      const errorPart = item.error ? ` (error: ${item.error})` : ''

      lines.push(
        `- [${item.status}] ${item.id} (${item.kind}): ${item.title}${refPart}${summaryPart}${errorPart}`,
      )
    }
  }

  return { title: 'Delegations', content: lines.join('\n') }
}

function formatWatchesSection(watches: readonly BotWatchSummary[]): MemorySection | null {
  if (watches.length === 0) {
    return null
  }

  const lines = watches.map((watch) => {
    const next = watch.nextAt === null ? 'done' : `next=${formatIso(watch.nextAt)}`
    return `- ${watch.id} "${watch.label}" (${describeSpec(watch.spec)}, ${next}): ${watch.prompt}`
  })

  return { title: 'Active watches', content: lines.join('\n') }
}

function formatTrigger(trigger: BotTrigger): string {
  switch (trigger.kind) {
    case 'message':
      return trigger.by ? `[${trigger.by}]: ${trigger.text}` : trigger.text

    case 'notification': {
      const dataPart = trigger.data !== undefined ? `\nData: ${stringifyJson(trigger.data)}` : ''

      return `[Notification from ${trigger.source}]\n${trigger.text}${dataPart}`
    }

    case 'watch':
      return `[Scheduled watch "${trigger.label}" (${trigger.watchId})]\n${trigger.prompt}`

    case 'delegation': {
      const summaryPart = trigger.summary ? `\nSummary: ${trigger.summary}` : ''
      const errorPart = trigger.error ? `\nError: ${trigger.error}` : ''

      return `[Delegation update: ${trigger.delegationId} (${trigger.delegationKind}) "${trigger.title}" is now ${trigger.status}]${summaryPart}${errorPart}`
    }

    default: {
      const unexpected: never = trigger
      return unexpected
    }
  }
}

/** Collect unique attachments from the batch of triggers, bounded to `MAX_ATTACHMENTS`. */
export function collectTriggerAttachments(triggers: readonly BotTrigger[]): Attachment[] {
  const seen = new Set<string>()
  const collected: Attachment[] = []

  for (const trigger of triggers) {
    if (trigger.kind !== 'message') {
      continue
    }

    for (const attachment of trigger.attachments) {
      if (collected.length >= MAX_ATTACHMENTS) {
        return collected
      }

      if (!seen.has(attachment.id)) {
        seen.add(attachment.id)
        collected.push(attachment)
      }
    }
  }

  return collected
}

/** Plain text summary of triggers for memory retrieval / consolidation. */
export function summarizeTriggersText(triggers: readonly BotTrigger[]): string {
  return triggers.map(formatTrigger).join('\n\n')
}

/** Build the system context, user prompt, and attachments for a turn agent run. */
export function buildTurnPrompt(input: BuildTurnPromptInput): BuiltTurnPrompt {
  const sections: MemorySection[] = []

  if (input.instructions !== null && input.instructions.trim() !== '') {
    sections.push({ title: 'Bot instructions', content: input.instructions.trim() })
  }

  for (const section of input.memorySections) {
    if (section.content.trim() !== '') {
      sections.push(section)
    }
  }

  for (const section of input.contextSections) {
    if (section.content.trim() !== '') {
      sections.push(section)
    }
  }

  if (input.contextSections.length === 0 && input.messageContext !== null) {
    const formatted = formatContextObject(input.messageContext)

    if (formatted !== '') {
      sections.push({ title: 'Live context', content: formatted })
    }
  }

  const delegationsSection = formatDelegationsSection(input.availableDelegations, input.delegations)

  if (delegationsSection) {
    sections.push(delegationsSection)
  }

  const watchesSection = formatWatchesSection(input.watches)

  if (watchesSection) {
    sections.push(watchesSection)
  }

  if (input.silentAllowed) {
    sections.push({
      title: 'Proactive wakeup',
      content:
        'This is a proactive wakeup (not a direct user message). If there is nothing worth interrupting the user about, call bot_stay_silent so nothing is posted to the conversation.',
    })
  }

  const systemContext =
    sections.length === 0
      ? null
      : [
          `<bot_context name="${input.botName}" at="${formatIso(input.now)}">`,
          ...sections.map((section) => `## ${section.title}\n${section.content}`),
          '</bot_context>',
        ].join('\n\n')

  const prompt =
    input.triggers.length === 1 && input.triggers[0]?.kind === 'message' && !input.triggers[0].by
      ? input.triggers[0].text
      : summarizeTriggersText(input.triggers)

  return {
    systemContext,
    prompt,
    attachments: collectTriggerAttachments(input.triggers),
  }
}

/** Combine an optional system context section with assembled history lines for an agent run. */
export function buildTurnHistory(
  systemContext: string | null,
  memoryHistory: readonly Message[],
): Message[] {
  if (systemContext === null) {
    return [...memoryHistory]
  }

  return [{ role: 'system', content: systemContext }, ...memoryHistory]
}

export interface ExtractedTurnReply {
  readonly text: string
  readonly silent: boolean
  readonly attachments: readonly Attachment[]
  readonly metadata: JsonObject | null
}

/** Extract text, optional silent flag, attachments, and metadata from a settled turn agent's `output`. */
export function extractTurnReply(output: JsonValue | null): ExtractedTurnReply {
  let inner: JsonValue | null = output

  if (Predicate.isObject(inner) && 'consumedSteerMessageIds' in inner && 'output' in inner) {
    inner = inner.output ?? null
  }

  if (inner === null || inner === undefined) {
    return { text: '', silent: false, attachments: [], metadata: null }
  }

  if (Predicate.isString(inner)) {
    return { text: inner, silent: false, attachments: [], metadata: null }
  }

  if (Predicate.isObject(inner)) {
    const silent = inner.silent === true
    const attachments = attachmentsFrom(inner.attachments)
    const metadata = isJsonObject(inner.metadata) ? inner.metadata : null

    if (Predicate.isString(inner.text)) {
      return { text: inner.text, silent, attachments, metadata }
    }

    if (silent) {
      return { text: '', silent: true, attachments, metadata }
    }

    return { text: stringifyJson(inner), silent: false, attachments, metadata }
  }

  return { text: stringifyJson(inner), silent: false, attachments: [], metadata: null }
}

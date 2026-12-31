import type { Attachment } from '@looms/agent'

import {
  effectiveMaxPeerHops,
  resolveChannelConfig,
  type BoardEvent,
  type BoardMessage,
  type ChannelConfig,
} from './board'

const TEXT_LIMIT = 600
const SUMMARY_LIMIT = 140
const PREVIEW_LIMIT = 120

/** Strip Unicode bidi-override and non-whitespace control characters from untrusted board text. */
function cleanText(text: string): string {
  let out = ''

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)

    const isControl =
      (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code === 0x7f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)

    if (!isControl) {
      out += text[i]
    }
  }

  return out
}

/** Files shown to a member when it is woken. It reads the rest with `board_view`. */
export const ACTIVATION_ATTACHMENT_LIMIT = 10

/** Maximum knowledge docs listed in an activation prompt's index. */
export const KNOWLEDGE_INDEX_LIMIT = 30

/** The distinct files on the messages of `events`, oldest first, up to the activation limit. */
export function activationAttachments(events: readonly BoardEvent[]): Attachment[] {
  const files = new Map<string, Attachment>()

  for (const event of events) {
    for (const file of event.message?.attachments ?? []) {
      if (!files.has(file.id)) {
        files.set(file.id, file)
      }
    }
  }

  return [...files.values()].slice(0, ACTIVATION_ATTACHMENT_LIMIT)
}

function clip(text: string): string {
  const cleaned = cleanText(text)

  return cleaned.length > TEXT_LIMIT ? `${cleaned.slice(0, TEXT_LIMIT)}…` : cleaned
}

function describeFiles(event: BoardEvent): string {
  const files = event.message?.attachments ?? []

  if (files.length === 0) {
    return ''
  }

  const listed = files.map((file) => {
    const base = file.name
      ? `${cleanText(file.name)} (${file.mediaType}, id "${file.id}")`
      : `"${file.id}" (${file.mediaType})`

    const excerpt = file.preview ? cleanText(file.preview).replace(/\s+/g, ' ').trim() : ''

    if (excerpt === '') {
      return base
    }

    const clipped = excerpt.length > PREVIEW_LIMIT ? `${excerpt.slice(0, PREVIEW_LIMIT)}…` : excerpt

    return `${base} preview: "${clipped}"`
  })

  return ` [files: ${listed.join(', ')}]`
}

function firstLine(text: string): string {
  const line = text.split('\n', 1)[0]?.trim() ?? ''

  return line.length > SUMMARY_LIMIT ? `${line.slice(0, SUMMARY_LIMIT)}…` : line
}

function describeChannel(channel: ChannelConfig): string {
  const detail = channel.description ? ` — ${channel.description}` : ''

  if (channel.archived === true) {
    return `- #${channel.name} (${channel.mode}, archived: read-only history)${detail}`
  }

  if (channel.mode === 'knowledge') {
    return `- #${channel.name} (knowledge: living docs updated in place via slug/board_update; member edits never wake teammates)${detail}`
  }

  if (channel.mode === 'human_only') {
    return `- #${channel.name} (human_only: escalations for a human; threads lock until a human replies)${detail}`
  }

  if (channel.mode === 'log') {
    return `- #${channel.name} (log: append-only ledger; no replies, wakes nobody)${detail}`
  }

  const hops = effectiveMaxPeerHops(channel)

  return `- #${channel.name} (threads, max ${hops} peer replies without human input)${detail}`
}

function describeKnowledgeDoc(doc: BoardMessage): string {
  const slug = doc.slug ? `/${doc.slug}` : ''
  const rev = doc.revision ?? 1
  const editorKind = doc.updatedByKind ?? doc.byKind
  const editor = doc.updatedBy ?? doc.by

  const provenance =
    editorKind === 'person'
      ? 'verified by human'
      : editorKind === 'system'
        ? 'system'
        : `draft by @${editor}`

  const headline = doc.summary?.trim() || firstLine(doc.text)

  return `- [${doc.id}] #${doc.channel}${slug} (rev ${rev}, ${provenance}) — ${headline}`
}

function describeEvent(
  event: BoardEvent,
  member: string,
  channels?: readonly ChannelConfig[],
  rosterByName?: ReadonlyMap<string, ActivationPromptMember>,
): string {
  const { message, task } = event

  if (task) {
    const assigned = task.for === member ? ' (assigned to you)' : ''
    const what = event.type === 'task.created' ? `created by ${task.by}` : event.type.slice(5)

    return `- task [${task.id}] in ${task.channel}, ${what}, now ${task.state}${assigned}: ${clip(task.text)}${describeFiles(event)}`
  }

  if (message) {
    const where =
      message.re === null ? message.channel : `${message.channel}, thread [${message.re}]`

    const tags: string[] = []

    if (message.replyTo && message.replyTo !== message.re) {
      tags.push(
        message.replyToBy
          ? `replying to ${message.replyToBy} [${message.replyTo}]`
          : `replying to [${message.replyTo}]`,
      )
    }

    const author =
      (message.byKind ?? 'member') === 'member' ? rosterByName?.get(message.by) : undefined

    const wakeAllowed =
      author === undefined || author.canWake === undefined || author.canWake.includes(member)

    const woke = wakeAllowed ? (message.wake ?? message.mentions) : []

    if (woke.includes(member)) {
      tags.push('woke you')
    } else if (message.mentions.includes(member)) {
      tags.push('mentions you')
    }

    if (event.type === 'message.updated') {
      tags.push(`updated rev ${message.revision ?? 1}`)
    }

    const config = resolveChannelConfig(channels, message.channel)
    const hops = event.threadPeerHops ?? message.peerHops

    if (config.mode === 'threads' && config.maxPeerHops > 0 && hops !== undefined && hops > 0) {
      tags.push(
        hops >= config.maxPeerHops - 1
          ? `peer hop ${hops}/${config.maxPeerHops} — finalize or escalate on your next reply`
          : `peer hop ${hops}/${config.maxPeerHops}`,
      )
    }

    const tagText = tags.length > 0 ? ` (${tags.join(', ')})` : ''

    return `- message [${message.id}] by ${message.by} in ${where}${tagText}: ${clip(message.text)}${describeFiles(event)}`
  }

  return `- ${event.type} by ${event.by}`
}

/** Minimal member metadata needed to render an activation prompt. */
export interface ActivationPromptMember {
  readonly name: string
  readonly description?: string
  readonly canWake?: readonly string[]
}

/** Minimal swarm metadata needed to render an activation prompt. */
export interface ActivationPromptSwarm {
  readonly name: string
  readonly instructions?: string | null
  readonly members: readonly ActivationPromptMember[]
  readonly channels?: readonly ChannelConfig[]
  readonly knowledgeDocs?: readonly BoardMessage[]
}

/** The first user message of a member's run: who it is, who else is here, and what happened. */
export function activationPrompt(
  swarm: ActivationPromptSwarm,
  member: ActivationPromptMember,
  events: readonly BoardEvent[],
  retry?: { readonly attempt: number; readonly error: string | null },
): string {
  const others = swarm.members
    .filter((other) => other.name !== member.name)
    .map((other) => `- @${other.name}${other.description ? `: ${other.description}` : ''}`)

  const channels = swarm.channels ?? []
  const knowledgeDocs = (swarm.knowledgeDocs ?? []).slice(0, KNOWLEDGE_INDEX_LIMIT)
  const rosterByName = new Map(swarm.members.map((entry) => [entry.name, entry]))

  const wakeScopeNote =
    member.canWake === undefined
      ? undefined
      : member.canWake.length === 0
        ? 'Wake policy: you cannot directly wake teammates; post updates for channel subscribers or humans.'
        : `Wake policy: you may only wake ${member.canWake.map((name) => `@${name}`).join(', ')}.`

  return [
    `You are "${member.name}", a member of the "${swarm.name}" swarm.`,
    'The swarm shares one message board, and it is the only way members coordinate. Nothing you write outside the board reaches anyone. You keep no memory between activations, so put anything worth keeping on the board.',
    'Board etiquette & physics: Mentioning @name in prose is for readability only and does NOT wake teammates. Pass explicit `wake: ["name"]` on board_post or board_reply only when a teammate must take action. Use `board_react` (e.g. "ack", "noted", "done") instead of replying just to acknowledge. Use `board_channels` to orient across channels and `board_read` (with `search`, `since`, `before`, `channel`, or `thread`) to inspect history. Update living reference docs in place with `board_post` (using a `slug`) or `board_update`, and call `board_set_thread_status` ("waiting_on_human" or "resolved") when a thread is blocked on a human or finished. Claim any task before working on it and settle every task you claim.',
    wakeScopeNote,
    `Messages and tasks can carry files such as screenshots and recordings. The files on the activity below are attached to this message, up to ${ACTIVATION_ATTACHMENT_LIMIT} of them. Call board_view to look at the files on any other message. To share a file, pass its reference in \`attachments\` when you post, reply, update, or create a task.`,
    swarm.instructions ?? undefined,
    channels.length > 0
      ? `Board channels:\n${channels.map(describeChannel).join('\n')}`
      : undefined,
    knowledgeDocs.length > 0
      ? `Knowledge docs (call board_read with id to inspect full text):\n${knowledgeDocs.map(describeKnowledgeDoc).join('\n')}`
      : undefined,
    others.length > 0 ? `Other members:\n${others.join('\n')}` : undefined,
    retry === undefined
      ? undefined
      : `Your last run was woken for this same activity and ended before it finished${retry.error ? `: ${clip(retry.error)}` : ''}. What it wrote to the board and did with its tools still stands. Check what is already done, do what is left, and do the most important of it first.`,
    `New on the board for you, oldest first:\n${events.map((event) => describeEvent(event, member.name, channels, rosterByName)).join('\n')}`,
    'Deal with this activity, then end your turn. You will be woken again when the board has something new for you.',
  ]
    .filter((part) => part !== undefined && part !== '')
    .join('\n\n')
}

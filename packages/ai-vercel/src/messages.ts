import { type JSONValue, type ModelMessage } from 'ai'
import { Option, Predicate, Schema } from 'effect'

import type { AgentRunContext, Attachment, Message, ReasoningPart, ToolCall } from '@looms/agent'
import type { JsonValue } from '@looms/core'

const decodeJson = Schema.decodeOption(Schema.fromJsonString(Schema.Json))

const decodeMetadata = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Json)),
)

function toAiJson(value: Schema.Json): JSONValue {
  if (
    value === null ||
    Predicate.isString(value) ||
    Predicate.isNumber(value) ||
    Predicate.isBoolean(value)
  ) {
    return value
  }

  if (Array.isArray(value)) {
    return value.map(toAiJson)
  }

  const converted: Record<string, JSONValue> = {}

  for (const [key, nested] of Object.entries(value)) {
    converted[key] = toAiJson(nested)
  }

  return converted
}

/** An attachment's bytes (or base64 text), or a URL the model provider can fetch. */
export type AttachmentData = Uint8Array | ArrayBuffer | string | URL

/**
 * Reads an attachment for a model call. Return `null` for a file the model should not be sent:
 * one that is gone, too large, or of a type the model cannot read. The message then names the
 * file in its text so the model knows it exists.
 */
export type AttachmentResolver = (
  attachment: Attachment,
  run: AgentRunContext,
) => AttachmentData | null | Promise<AttachmentData | null>

export interface ToModelMessagesOptions {
  /**
   * Attachment contents by attachment id, from `resolveAttachments`. An attachment missing here
   * is sent by its `url` when it has one and named in the text otherwise.
   */
  readonly attachments?: ReadonlyMap<string, AttachmentData>
}

/** Resolves every attachment in `messages` once, for `toModelMessages`. */
export function resolveAttachments(
  messages: readonly Message[],
  resolve: AttachmentResolver,
  run: AgentRunContext,
): Promise<Map<string, AttachmentData>> {
  const pending = new Map<string, Promise<AttachmentData | null>>()

  for (const message of messages) {
    for (const attachment of message.attachments ?? []) {
      if (!pending.has(attachment.id)) {
        // Called inside a promise so a resolver that throws rejects instead of throwing here.
        pending.set(
          attachment.id,
          Promise.resolve().then(() => resolve(attachment, run)),
        )
      }
    }
  }

  return Promise.all([...pending].map(([id, data]) => data.then((value) => ({ id, value })))).then(
    (entries) => {
      const resolved = new Map<string, AttachmentData>()

      for (const { id, value } of entries) {
        if (value !== null) {
          resolved.set(id, value)
        }
      }

      return resolved
    },
  )
}

type UserPart =
  | { type: 'text'; text: string }
  | { type: 'image'; image: AttachmentData; mediaType: string }
  | { type: 'file'; data: AttachmentData; mediaType: string; filename?: string }

function describeAttachment(attachment: Attachment): string {
  return `${attachment.name ?? attachment.id} (${attachment.mediaType})`
}

function userContent(
  message: Message,
  attachments: ReadonlyMap<string, AttachmentData> | undefined,
): string | UserPart[] {
  const files = message.attachments ?? []

  if (files.length === 0) {
    return message.content
  }

  const parts: UserPart[] = []
  const unsent: string[] = []

  for (const attachment of files) {
    const data =
      attachments?.get(attachment.id) ?? (attachment.url ? new URL(attachment.url) : null)

    if (data === null) {
      unsent.push(describeAttachment(attachment))
    } else if (attachment.mediaType.startsWith('image/')) {
      parts.push({ type: 'image', image: data, mediaType: attachment.mediaType })
    } else if (attachment.name) {
      parts.push({
        type: 'file',
        data,
        mediaType: attachment.mediaType,
        filename: attachment.name,
      })
    } else {
      parts.push({ type: 'file', data, mediaType: attachment.mediaType })
    }
  }

  const note = unsent.length > 0 ? `[Attached, not shown to the model: ${unsent.join(', ')}]` : ''

  const text = [message.content, note].filter(Boolean).join('\n\n')

  if (parts.length === 0) {
    return text
  }

  return text ? [{ type: 'text', text }, ...parts] : parts
}

/** Provider metadata as the AI SDK types it: one JSON object per provider. */
type ProviderMetadata = Record<string, Record<string, JSONValue>>

type AssistantPart =
  | { type: 'reasoning'; text: string; providerOptions?: ProviderMetadata }
  | { type: 'text'; text: string }
  | { type: 'tool-call'; toolCallId: string; toolName: string; input: JsonValue }

function toProviderMetadata(metadata: NonNullable<ReasoningPart['metadata']>): ProviderMetadata {
  return Object.fromEntries(
    Object.entries(metadata).map(([provider, fields]) => [
      provider,
      Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, toAiJson(value)])),
    ]),
  )
}

/** The thinking behind a reply, from a step's `reasoning`, in the form a message keeps it. */
export function toLoomsReasoning(
  parts: ReadonlyArray<{
    readonly type: string
    readonly text?: string
    readonly providerOptions?: unknown
  }>,
): ReasoningPart[] {
  return parts.flatMap((part) => {
    if (part.type !== 'reasoning') {
      return []
    }

    const text = part.text ?? ''
    const metadata = Option.getOrUndefined(decodeMetadata(part.providerOptions))

    // Encrypted thinking has no text, only metadata.
    if (text === '' && metadata === undefined) {
      return []
    }

    return [metadata === undefined ? { text } : { text, metadata }]
  })
}

export function toModelMessages(
  messages: readonly Message[],
  options: ToModelMessagesOptions = {},
): ModelMessage[] {
  const converted: ModelMessage[] = []

  for (const message of messages) {
    switch (message.role) {
      case 'system':
        break
      case 'user':
        converted.push({ role: 'user', content: userContent(message, options.attachments) })
        break

      case 'assistant': {
        const toolCalls = message.toolCalls ?? []
        const reasoning = message.reasoning ?? []

        if (toolCalls.length === 0 && reasoning.length === 0) {
          converted.push({ role: 'assistant', content: message.content })
          break
        }

        const content: AssistantPart[] = reasoning.map((part) =>
          part.metadata === undefined
            ? { type: 'reasoning', text: part.text }
            : {
                type: 'reasoning',
                text: part.text,
                providerOptions: toProviderMetadata(part.metadata),
              },
        )

        if (message.content) {
          content.push({ type: 'text', text: message.content })
        }

        for (const toolCall of toolCalls) {
          content.push({
            type: 'tool-call',
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            input: toolCall.arguments,
          })
        }

        converted.push({ role: 'assistant', content })
        break
      }

      case 'tool':
        converted.push({
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: message.toolCallId ?? message.name ?? 'unknown',
              toolName: message.name ?? 'unknown',
              output: toolOutput(message, options.attachments),
            },
          ],
        })

        break

      default: {
        const exhaustiveCheck: never = message.role
        return exhaustiveCheck
      }
    }
  }

  return converted
}

type ToolFilePart = {
  type: 'file'
  data: { type: 'data'; data: Uint8Array | ArrayBuffer | string } | { type: 'url'; url: URL }
  mediaType: string
  filename?: string
}

type ToolOutput =
  | { type: 'json'; value: JSONValue }
  | { type: 'text'; value: string }
  | { type: 'content'; value: Array<{ type: 'text'; text: string } | ToolFilePart> }

/**
 * A tool result as the model reads it. Files on the result are sent beside its text. A file
 * that cannot be read is left out: the result's own text already names it.
 */
function toolOutput(
  message: Message,
  attachments: ReadonlyMap<string, AttachmentData> | undefined,
): ToolOutput {
  const files: ToolFilePart[] = []

  for (const attachment of message.attachments ?? []) {
    const found =
      attachments?.get(attachment.id) ?? (attachment.url ? new URL(attachment.url) : null)

    if (found !== null) {
      const data: ToolFilePart['data'] =
        found instanceof URL ? { type: 'url', url: found } : { type: 'data', data: found }

      files.push(
        attachment.name
          ? { type: 'file', data, mediaType: attachment.mediaType, filename: attachment.name }
          : { type: 'file', data, mediaType: attachment.mediaType },
      )
    }
  }

  if (files.length > 0) {
    return { type: 'content', value: [{ type: 'text', text: message.content }, ...files] }
  }

  return Option.match(decodeJson(message.content), {
    onNone: () => ({ type: 'text', value: message.content }),
    onSome: (value) => ({ type: 'json', value: toAiJson(value) }),
  })
}

export function toLoomsToolCalls(
  calls: ReadonlyArray<{ toolCallId: string; toolName: string; input: JsonValue }>,
): ToolCall[] {
  return calls.map((call) => ({
    id: call.toolCallId,
    name: call.toolName,
    arguments: call.input,
  }))
}

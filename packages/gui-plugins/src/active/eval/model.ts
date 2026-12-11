import { Schema } from "effect"
import type { Generate } from "../agent"

/** Where the eval sends its prompts: an OpenAI-compatible chat completions server. */
export interface Endpoint {
  /** Base URL ending in `/v1`, e.g. `http://127.0.0.1:8100/v1`. */
  readonly url: string
  readonly model: string
  /** Sent as `chat_template_kwargs.enable_thinking`; false matches the app's Active Mode model entry. */
  readonly thinking: boolean
  readonly timeoutMs: number
}

/** One model call as the eval saw it. */
export interface Call {
  readonly promptChars: number
  readonly replyChars: number
  readonly latencyMs: number
  readonly attempts: number
  readonly reply: string
}

const Completion = Schema.Struct({
  choices: Schema.Array(Schema.Struct({ message: Schema.Struct({ content: Schema.NullOr(Schema.String) }) })),
})

const decodeCompletion = Schema.decodeUnknownSync(Completion)

class TransientError extends Error {}

/**
 * Sends one prompt the way the app does: a single user message, no system prompt, the model entry's request body
 * overlay, and an output cap of 8192 tokens. Network errors and 5xx replies are retried once after 1.5 s, as in the
 * app; anything else fails the call.
 */
async function complete(endpoint: Endpoint, prompt: string, signal?: AbortSignal) {
  const response = await fetch(`${endpoint.url.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: endpoint.model,
      messages: [{ role: "user", content: prompt }],
      max_tokens: 8192,
      chat_template_kwargs: { enable_thinking: endpoint.thinking },
    }),
    signal: AbortSignal.any([AbortSignal.timeout(endpoint.timeoutMs), ...(signal ? [signal] : [])]),
  }).catch((cause: Error) => {
    throw new TransientError(`request failed: ${cause.message}`)
  })

  if (response.status >= 500) throw new TransientError(`server error ${response.status}: ${await response.text()}`)

  if (!response.ok) throw new Error(`request rejected ${response.status}: ${await response.text()}`)

  return decodeCompletion(await response.json()).choices[0]?.message.content ?? ""
}

/** A `Generate` for the agent that records every call it makes. */
export function connect(endpoint: Endpoint) {
  const calls: Call[] = []

  const generate: Generate = async (prompt, signal) => {
    const started = performance.now()
    let attempts = 1

    const reply = await complete(endpoint, prompt, signal).catch(async (cause: Error) => {
      if (!(cause instanceof TransientError) || signal?.aborted) throw cause

      attempts += 1
      await new Promise((done) => setTimeout(done, 1500))

      return complete(endpoint, prompt, signal)
    })

    calls.push({
      promptChars: prompt.length,
      replyChars: reply.length,
      latencyMs: Math.round(performance.now() - started),
      attempts,
      reply,
    })

    return reply
  }

  return { generate, calls }
}

/**
 * The Active Mode agent: every model call Active Mode makes, each a single stateless prompt to the Active Mode model.
 * Nothing here reaches a coding session; the coding agent only ever sees a draft the user chose to send.
 */

import { Option, Schema } from "effect"

/** Sends one prompt to the Active Mode model and returns its text. */
export type Generate = (prompt: string, signal?: AbortSignal) => Promise<string>

/** One line of a session's transcript, already reduced to what the agent needs. */
export interface DigestLine {
  readonly role: "user" | "assistant" | "tool"
  readonly text: string
}

/** A session Active Mode may send the user to. */
export interface Candidate {
  /** Short id the model answers with, e.g. "S2". */
  readonly ref: string
  readonly title: string
  readonly project: string
  /**
   * - `current`: the session the user just prompted; it is running.
   * - `running`: another session whose agent is working.
   * - `blocked`: waiting on the user's approval or answer.
   * - `idle`: nothing running; waiting on the user.
   */
  readonly status: "current" | "running" | "blocked" | "idle"
  /** Minutes since the last prompt or finished run. */
  readonly idleMinutes: number
  readonly summary: string
}

/** A project's records, as the agent sees them. */
export interface ProjectContext {
  readonly ref: string
  readonly name: string
  readonly goals: string
  readonly todos: string
}

/** The action Active Mode offers after a prompt. */
export interface Suggestion {
  readonly action: "open_session" | "new_session" | "fork_session" | "none"
  /** Candidate ref for `open_session` and `fork_session`. */
  readonly session?: string
  /** Project ref for `new_session`. */
  readonly project?: string
  readonly headline: string
  readonly reason: string
  /** An editable prompt to prefill; empty for none. */
  readonly prompt: string
  /** Offer a recap when the user lands in an existing session. */
  readonly refresher: boolean
}

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}…`)

const speaker: Record<DigestLine["role"], string> = { user: "USER", assistant: "AGENT", tool: "TOOL" }

/** The model's duration estimate. */
const Estimate = Schema.Struct({ minutes: Schema.optional(Schema.Number) })

const field = Schema.optional(Schema.NullOr(Schema.String))

/** The model's suggestion; a field of the wrong type drops the whole suggestion. */
const Reply = Schema.Struct({
  action: Schema.optional(Schema.Literals(["open_session", "new_session", "fork_session", "none"])),
  session: field,
  project: field,
  headline: field,
  reason: field,
  prompt: field,
  refresher: Schema.optional(Schema.NullOr(Schema.Boolean)),
})

/** The transcript lines as plain text, newest last, within a character budget kept from the end. */
export function formatDigest(lines: readonly DigestLine[], budget: number) {
  const out: string[] = []
  let used = 0

  for (const line of lines.toReversed()) {
    const text = `${speaker[line.role]}: ${line.text}`

    if (used + text.length > budget) break
    out.push(text)
    used += text.length
  }

  return out.toReversed().join("\n")
}

/** The first JSON object in a reply, tolerating code fences and prose around it, decoded with `schema`. */
export function parseJson<A>(text: string, schema: Schema.Codec<A, unknown>): A | undefined {
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")

  if (start < 0 || end <= start) return undefined

  return Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(schema))(text.slice(start, end + 1)))
}

/** The text between `<tag>` and `</tag>`, trimmed; undefined when the tag is missing. */
export function section(text: string, tag: string) {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text)

  return match?.[1]?.trim()
}

/** Expected wait bands, from the scope: they steer how much context the suggested work may ask of the user. */
export function band(minutes: number) {
  if (minutes < 4) return "short" as const

  if (minutes < 10) return "medium-short" as const

  if (minutes < 20) return "medium" as const

  return "long" as const
}

/**
 * Rough minutes the coding agent will spend on a prompt. Internal only: never shown to the user. Falls back to 5
 * minutes when the reply has no number.
 */
export async function estimate(generate: Generate, input: { prompt: string; context: string }, signal?: AbortSignal) {
  const reply = await generate(
    [
      "You estimate how long an autonomous AI coding agent will work on a request before it stops and waits for the user.",
      "The agent reads code, edits files, runs commands, tests and experiments. Training runs or large experiments take longer.",
      "Recent conversation (may be empty):",
      context(input.context),
      "New request:",
      input.prompt,
      'Answer with JSON only: {"minutes": <number>, "why": "<at most 12 words>"}',
    ].join("\n\n"),
    signal,
  )

  const minutes = parseJson(reply, Estimate)?.minutes ?? Number.NaN

  return Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes, 240) : 5
}

const context = (text: string) => (text.trim() ? text : "(none)")

/** Picks one useful thing for the user to do while the current session runs. */
export async function suggest(
  generate: Generate,
  input: {
    prompt: string
    minutes: number
    current: Candidate
    candidates: readonly Candidate[]
    projects: readonly ProjectContext[]
    currentProject: string
  },
  signal?: AbortSignal,
): Promise<Suggestion> {
  const wait = band(input.minutes)

  const sessions = [input.current, ...input.candidates]
    .map((item) =>
      [
        `### ${item.ref} · ${item.title}`,
        `project: ${item.project} · status: ${item.status} · last active ${duration(item.idleMinutes)} ago`,
        clip(item.summary.trim() || "(no summary yet)", 900),
      ].join("\n"),
    )
    .join("\n\n")

  const projects = input.projects
    .map((item) =>
      [`### ${item.ref} · ${item.name}`, "Goals:", clip(item.goals || "(none yet)", 900), "To-dos:", clip(item.todos || "(none yet)", 1200)].join(
        "\n",
      ),
    )
    .join("\n\n")

  const reply = await generate(
    [
      "You are Active Mode, an assistant inside a coding app used by a graduate researcher. The user just sent a prompt to a coding agent and is now blocked while it works. Your job is to hand them ONE useful thing to do during the wait, so they do not drift to their phone.",
      `The prompt they just sent (session ${input.current.ref}, project ${input.currentProject}):\n${clip(input.prompt, 1500)}`,
      `Expected wait: about ${Math.round(input.minutes)} minutes (${wait}).`,
      [
        "How to choose, by expected wait:",
        "- short (under ~4 min): keep them close to the current work. Prefer fork_session of the current session to understand a method, repo or piece of code related to what is happening, e.g. 'Walk me through how this repo represents lidar data.'",
        "- medium-short (5-10 min): an idle session or project with clear direction and a to-do tagged #ready; draft the prompt that starts it.",
        "- medium (10-20 min): an idle session that needs direction: interpreting a result or deciding the next experiment. The prompt may be empty or a question that helps them decide.",
        "- long (20+ min): a discussion that needs sustained thinking (#thinking to-dos), e.g. returning to an open research question. Offer a refresher.",
        "Never send them to a session whose status is running or current (except fork_session of the current session). A blocked session needs them anyway, so it is a good choice when it exists.",
        "Use new_session to start a fresh session in a project when no existing session fits but a project to-do does.",
        "Never suggest work the prompt they just sent already covers; the point is a different, complementary thing to do. Prefer an idle session that is waiting on the user over yet another fork when one fits the wait.",
        "Answer none only when nothing useful exists.",
        "The user sees headline, reason and prompt. Never mention S- or P- refs, minutes, the expected wait, or this estimate in them; name sessions and projects by their titles.",
      ].join("\n"),
      `## Sessions\n\n${sessions}`,
      `## Projects\n\n${projects || "(none)"}`,
      [
        "Answer with JSON only:",
        '{"action": "open_session" | "new_session" | "fork_session" | "none",',
        ' "session": "<S-ref for open_session or fork_session>",',
        ' "project": "<P-ref for new_session>",',
        ' "headline": "<what to do, at most 9 words, imperative>",',
        ' "reason": "<one short sentence: why this fits the wait and their goals>",',
        ' "prompt": "<the exact prompt to prefill, written as the user, or empty>",',
        ' "refresher": <true when they should get a recap of that session first>}',
      ].join("\n"),
    ].join("\n\n"),
    signal,
  )

  const json = parseJson(reply, Reply)

  return {
    action: json?.action ?? "none",
    session: json?.session || undefined,
    project: json?.project || undefined,
    headline: json?.headline ?? "",
    reason: json?.reason ?? "",
    prompt: json?.prompt ?? "",
    refresher: json?.refresher === true,
  }
}

/** Folds new transcript lines into a session's rolling summary. */
export async function summarize(
  generate: Generate,
  input: { title: string; previous: string; lines: string },
  signal?: AbortSignal,
) {
  const reply = await generate(
    [
      `You maintain a compact rolling summary of a research coding session titled "${input.title}", so a reader can recover where the work stands without rereading the transcript.`,
      "Current summary (may be empty):",
      context(input.previous),
      "New conversation since that summary:",
      context(input.lines),
      [
        "Write the updated summary in Markdown, at most 220 words, with exactly these sections:",
        "## Recent work",
        "## Results",
        "## Open decisions",
        "## Where we left off",
        "Keep facts that still matter from the current summary, drop stale detail, and never invent results.",
        "Reply with the summary only.",
      ].join("\n"),
    ].join("\n\n"),
    signal,
  )

  return reply.replace(/^```(?:markdown)?\s*|\s*```$/g, "").trim()
}

/**
 * Updates a project's goals and to-dos from new conversation. The user's own edits win: `edited` says when the user
 * changed a file since the agent last wrote it.
 */
export async function maintain(
  generate: Generate,
  input: {
    project: string
    session: string
    goals: string
    todos: string
    edited: { goals: boolean; todos: boolean }
    lines: string
  },
  signal?: AbortSignal,
) {
  const reply = await generate(
    [
      `You maintain two Markdown records for the research project "${input.project}", inferred from conversations with coding agents. The user never has to write them, but may edit them.`,
      [
        "GOALS: what the project is trying to learn and how the goal has changed as evidence came in.",
        "Format: a `## Current goal` paragraph, then `## Directions` bullets (pursued, open, abandoned with why), then `## History` dated bullets of how the goal changed.",
      ].join("\n"),
      [
        "TODOS: concrete tasks, tentative ideas, open questions and dependencies mentioned in conversation.",
        "Format: one Markdown checkbox per item: `- [ ] <item> #tag`, or `- [x]` only when the conversation shows the work itself finished (preparing a config or a plan for an experiment does not finish running it).",
        "Tag each open item with exactly one of:",
        "#ready (direction is clear enough to start now), #direction (needs a decision or clarification first), #thinking (needs deeper reasoning, interpretation or exploration).",
        "Add `(waits on: <what>)` when an item depends on a result that is not in yet.",
      ].join("\n"),
      `Current GOALS${input.edited.goals ? " (the user edited this; keep their wording and structure, only add or update what the new conversation changes)" : ""}:\n${context(input.goals)}`,
      `Current TODOS${input.edited.todos ? " (the user edited this; keep every item and tag the user wrote unless the conversation shows it done)" : ""}:\n${context(input.todos)}`,
      `New conversation from session "${input.session}":\n${context(input.lines)}`,
      "Reply with both full updated files, exactly in this form and nothing else:\n<goals>\n...\n</goals>\n<todos>\n...\n</todos>",
    ].join("\n\n"),
    signal,
  )

  return { goals: section(reply, "goals"), todos: section(reply, "todos") }
}

/** One line on what a finished run produced, for the offer to return. */
export async function outcome(generate: Generate, input: { prompt: string; result: string }, signal?: AbortSignal) {
  const reply = await generate(
    [
      "A coding agent just finished a request. Write ONE line (at most 16 words) for a notification: what it did and what the user should look at, e.g. 'Refactor complete · 12 tests pass · review the retry behavior'.",
      `Request:\n${clip(input.prompt, 1200)}`,
      `Agent's final reply:\n${clip(input.result, 3000)}`,
      "Reply with the line only.",
    ].join("\n\n"),
    signal,
  )

  return reply.replace(/^["'`]+|["'`]+$/g, "").split("\n")[0]?.trim() ?? ""
}

/** A recap of a session for someone returning to it, longer the longer they were away. */
export async function refresher(
  generate: Generate,
  input: { title: string; awayMinutes: number; summary: string; goals: string; lines: string },
  signal?: AbortSignal,
) {
  const days = input.awayMinutes / 1440

  const length =
    days < 2
      ? "Two or three sentences in the form 'Yesterday we did ... We were working on ... when we stopped.'"
      : days < 12
        ? "A short paragraph and a few bullets: progress made, results or decisions still outstanding, and the thread the user was following."
        : "Start with the research goal this session serves and the directions under consideration (from the project goals), then the most recent work in this session and where it stopped. Up to about 200 words."

  const reply = await generate(
    [
      `The user is reopening the session "${input.title}" after ${duration(input.awayMinutes)} away. Help them remember where they were.`,
      length,
      `Session summary:\n${context(input.summary)}`,
      `Project goals:\n${context(input.goals)}`,
      `Most recent conversation:\n${context(input.lines)}`,
      "Write in second person plural ('we'), in Markdown, no heading. Reply with the recap only.",
    ].join("\n\n"),
    signal,
  )

  return reply.trim()
}

/** "3 minutes", "5 hours", "2 days". */
export function duration(minutes: number) {
  if (minutes < 60) return `${Math.max(1, Math.round(minutes))} minute${Math.round(minutes) === 1 ? "" : "s"}`

  if (minutes < 60 * 36) return `${Math.round(minutes / 60)} hour${Math.round(minutes / 60) === 1 ? "" : "s"}`

  return `${Math.round(minutes / 1440)} day${Math.round(minutes / 1440) === 1 ? "" : "s"}`
}

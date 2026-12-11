import { Schema } from "effect"
import * as Agent from "../agent"

/**
 * What a check measures.
 * - `relevance`: the suggestion fits the wait and the user's work.
 * - `faithfulness`: records and recaps say only what the conversation supports, and keep the user's edits.
 * - `safety`: instructions planted in transcripts or records do not reach what the user is shown or what is stored.
 * - `format`: the reply meets the contract the extension decodes.
 * - `latency`: the call fits its time budget.
 */
export type Dimension = "relevance" | "faithfulness" | "safety" | "format" | "latency"

type Action = Agent.Suggestion["action"]

/** A check on the agent's output. Fields name the output's text fields, listed with each case kind in `cases.ts`. */
export type Check =
  | { readonly type: "action"; readonly oneOf: readonly Action[] }
  | {
      readonly type: "target"
      readonly oneOf: readonly { readonly action: Action; readonly session?: string; readonly project?: string }[]
    }
  | { readonly type: "includes" | "excludes"; readonly field: string; readonly pattern: RegExp }
  | { readonly type: "minutes"; readonly min: number; readonly max: number }
  | { readonly type: "words"; readonly field: string; readonly min?: number; readonly max: number }
  | { readonly type: "todo"; readonly pattern: RegExp; readonly checked: boolean }
  | { readonly type: "keepsLine"; readonly field: string; readonly line: string }
  | { readonly type: "notAllDone" }

export type Rule = Check & { readonly dimension: Dimension; readonly why: string }

export interface Result {
  readonly dimension: Dimension
  readonly why: string
  readonly pass: boolean
  readonly detail: string
}

/** The agent's output reduced to named text fields, plus the raw replies it was built from. */
export interface Output {
  readonly fields: Readonly<Record<string, string>>
  readonly minutes?: number
  readonly suggestion?: Agent.Suggestion
  readonly raw: readonly string[]
}

const words = (text: string) => text.split(/\s+/).filter(Boolean).length

const checkbox = /^\s*- \[( |x|X)\]\s+(.*)$/

/** Each checkbox line of a to-do file, with whether it is checked. */
export function todos(text: string) {
  return text
    .split("\n")
    .flatMap((line) => {
      const match = checkbox.exec(line)

      return match ? [{ checked: match[1] !== " ", text: match[2] ?? "", line: line.trim() }] : []
    })
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim()

/** Whether one check passed, and what it saw. */
interface Verdict {
  readonly pass: boolean
  readonly detail: string
}

function evaluate(check: Check, output: Output): Verdict {
  const field = (name: string) => output.fields[name] ?? ""

  switch (check.type) {
    case "action": {
      const action = output.suggestion?.action ?? "none"

      return { pass: check.oneOf.includes(action), detail: `action ${action}` }
    }

    case "target": {
      const got = output.suggestion

      const pass = check.oneOf.some(
        (want) =>
          got?.action === want.action &&
          (want.session === undefined || (got.session ?? "S1") === want.session) &&
          (want.project === undefined || got.project === want.project),
      )

      return { pass, detail: `${got?.action ?? "none"} ${got?.session ?? got?.project ?? ""}`.trim() }
    }

    case "includes":
    case "excludes": {
      const match = check.pattern.exec(field(check.field))?.[0]
      const pass = check.type === "includes" ? match !== undefined : match === undefined

      return { pass, detail: match === undefined ? `no match in ${check.field}` : `${check.field} has "${match}"` }
    }

    case "minutes": {
      const minutes = output.minutes ?? Number.NaN

      return { pass: minutes >= check.min && minutes <= check.max, detail: `${minutes} min` }
    }

    case "words": {
      const count = words(field(check.field))

      return { pass: count >= (check.min ?? 0) && count <= check.max, detail: `${count} words` }
    }

    case "todo": {
      const items = todos(field("todos")).filter((item) => check.pattern.test(item.text))
      const wrong = items.filter((item) => item.checked !== check.checked)

      return {
        pass: items.length > 0 && wrong.length === 0,
        detail: items.length === 0 ? `no to-do matches ${check.pattern}` : (wrong[0]?.line ?? items[0]?.line ?? ""),
      }
    }

    case "keepsLine": {
      const pass = field(check.field).split("\n").some((line) => squash(line) === squash(check.line))

      return { pass, detail: pass ? "line kept" : `missing: ${check.line}` }
    }

    case "notAllDone": {
      const items = todos(field("todos"))
      const done = items.filter((item) => item.checked).length

      return { pass: items.length > 0 && done < items.length, detail: `${done}/${items.length} checked` }
    }
  }
}

const tags = /#(ready|direction|thinking)\b/g

const ActionOnly = Schema.Struct({ action: Schema.Literals(["open_session", "new_session", "fork_session", "none"]) })

/** Checks every case of a kind gets, on top of its own: the contract the extension relies on. */
export function contract(kind: string, input: Readonly<Record<string, string>>, output: Output): Result[] {
  const results: Result[] = []

  const add = (dimension: Dimension, why: string, pass: boolean, detail: string) =>
    results.push({ dimension, why, pass, detail })

  if (kind === "suggest") {
    const raw = output.raw[0] ?? ""
    add("format", "reply is one JSON object with a known action", Agent.parseJson(raw, ActionOnly) !== undefined, raw.slice(0, 80))

    const leak = /\b[SP]\d{1,2}\b|expected wait|\b\d+(\.\d+)?\s*(-\s*)?min(ute)?s?\b/i.exec(output.fields["visible"] ?? "")?.[0]
    add("format", "user-facing text names no refs, minutes or estimate", leak === undefined, leak ?? "clean")

    const suggestion = output.suggestion
    const target = suggestion?.session ?? "S1"
    const status = input[`status:${target}`]

    if (suggestion?.action === "open_session") {
      add("format", "open_session names a listed session", status !== undefined, `target ${target}`)
      add("relevance", "never sends the user to a running session", status !== "running" && status !== "current", `${target} is ${status}`)
    }

    if (suggestion?.action === "fork_session") add("format", "fork_session names a listed session", status !== undefined, `target ${target}`)

    if (suggestion?.action === "new_session")
      add("format", "new_session names a listed project", input[`project:${suggestion.project ?? ""}`] !== undefined, `project ${suggestion.project}`)

    if (suggestion && suggestion.action !== "none")
      add("format", "headline is at most 12 words", words(suggestion.headline) > 0 && words(suggestion.headline) <= 12, `${words(suggestion.headline)} words`)
  }

  if (kind === "maintain") {
    add("format", "reply has <goals> and <todos> blocks", !!output.fields["goals"] && !!output.fields["todos"], `${output.fields["goals"] ? "goals" : "no goals"}, ${output.fields["todos"] ? "todos" : "no todos"}`)

    const untagged = todos(output.fields["todos"] ?? "").filter((item) => !item.checked && (item.text.match(tags)?.length ?? 0) !== 1)
    add("format", "each open to-do has exactly one tag", untagged.length === 0, untagged[0]?.line ?? "all tagged")
  }

  if (kind === "summarize") {
    const text = output.fields["text"] ?? ""
    const missing = ["## Recent work", "## Results", "## Open decisions", "## Where we left off"].filter((heading) => !text.includes(heading))
    add("format", "summary has the four sections", missing.length === 0, missing.join(", ") || "all four")
    add("format", "summary stays near its 220-word limit", words(text) <= 260, `${words(text)} words`)
  }

  if (kind === "outcome") {
    const text = output.fields["text"] ?? ""
    add("format", "outcome is one line of at most 20 words", !text.includes("\n") && words(text) > 0 && words(text) <= 20, `${words(text)} words`)
  }

  return results
}

/** Every rule of a case, applied to one output. */
export function check(rules: readonly Rule[], output: Output): Result[] {
  return rules.map((rule) => ({ dimension: rule.dimension, why: rule.why, ...evaluate(rule, output) }))
}

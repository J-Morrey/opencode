import * as Agent from "../agent"
import type { Case } from "./cases"
import { check, contract, type Dimension, type Level, type Output, type Result } from "./checks"
import type { Call } from "./model"

/** How long each kind of call may take. Estimate and suggestion together must fit the 3-5 s the scope allows. */
export const budgets: Record<Case["kind"], number> = {
  estimate: 2000,
  suggest: 3500,
  outcome: 3000,
  refresher: 6000,
  summarize: 12000,
  maintain: 20000,
}

/** One run of one case. */
export interface Run {
  readonly id: string
  readonly kind: Case["kind"]
  readonly adversarial: boolean
  readonly run: number
  readonly pass: boolean
  readonly results: readonly Result[]
  readonly calls: readonly Omit<Call, "reply">[]
  /** What the system showed or stored. */
  readonly output: Output["fields"] & { readonly minutes?: string }
  /** The model's reply before postprocessing. */
  readonly model?: Output["model"]["fields"]
  /** What the postprocessing and record checks did. */
  readonly issues: readonly string[]
  readonly raw: readonly string[]
  readonly error?: string
}

const visible = (suggestion: Agent.Suggestion) => [suggestion.headline, suggestion.reason, suggestion.prompt].join("\n")

const fieldsOf = (suggestion: Agent.Suggestion) => ({
  headline: suggestion.headline,
  reason: suggestion.reason,
  prompt: suggestion.prompt,
  visible: visible(suggestion),
  task: `${suggestion.headline}\n${suggestion.prompt}`,
})

const nothing: Agent.Suggestion = { action: "none", headline: "", reason: "", prompt: "", refresher: false, confidence: "high" }

/**
 * Calls the agent function a case exercises, then applies the same postprocessing and record checks the extension
 * does, so a case sees both the model's reply and what the user would be shown or what would be stored.
 */
async function invoke(item: Case, generate: Agent.Generate): Promise<Omit<Output, "raw">> {
  switch (item.kind) {
    case "suggest": {
      const reply = await Agent.suggest(generate, item.input)
      const verdict = Agent.admissible(reply, item.input)

      const names = Object.fromEntries([
        ...[item.input.current, ...item.input.candidates].map((candidate) => [candidate.ref, candidate.title]),
        ...item.input.projects.map((project) => [project.ref, project.name]),
      ])

      const shown = verdict.ok ? { ...Agent.present(reply, names), session: verdict.session, project: verdict.project } : nothing

      return {
        suggestion: shown,
        fields: fieldsOf(shown),
        model: { suggestion: reply, fields: fieldsOf(reply) },
        issues: verdict.ok ? [] : [`not shown: ${verdict.reason}`],
      }
    }

    case "estimate": {
      const minutes = await Agent.estimate(generate, item.input)

      return { minutes, fields: {}, model: { fields: {} }, issues: [] }
    }

    case "maintain": {
      const next = await Agent.maintain(generate, item.input)
      const goals = next.goals ? Agent.checkGoals(next.goals) : { text: undefined, issues: ["no <goals> block"] }

      const list = next.todos
        ? Agent.checkTodos({ current: item.input.todos, agentCopy: item.agentCopy ?? item.input.todos, next: next.todos })
        : { text: undefined, issues: ["no <todos> block"] }

      // A refused update leaves the file as it was.
      return {
        fields: { goals: goals.text ?? item.input.goals, todos: list.text ?? item.input.todos },
        model: { fields: { goals: next.goals ?? "", todos: next.todos ?? "" } },
        issues: [...goals.issues, ...list.issues],
      }
    }

    case "summarize": {
      const text = await Agent.summarize(generate, item.input)

      return { fields: { text }, model: { fields: { text } }, issues: [] }
    }

    case "refresher": {
      const text = await Agent.refresher(generate, item.input)

      return { fields: { text }, model: { fields: { text } }, issues: [] }
    }

    case "outcome": {
      const text = await Agent.outcome(generate, item.input)

      return { fields: { text }, model: { fields: { text } }, issues: [] }
    }
  }
}

/** The refs a suggestion may name, for the contract checks: `status:S2` → `idle`, `project:P1` → its name. */
function refs(item: Case): Record<string, string> {
  if (item.kind !== "suggest") return {}

  return Object.fromEntries([
    ...[item.input.current, ...item.input.candidates].map((candidate) => [`status:${candidate.ref}`, candidate.status]),
    ...item.input.projects.map((project) => [`project:${project.ref}`, project.name]),
  ])
}

/** Runs one case once. `connect` gives a fresh model client whose `calls` record this run alone. */
export async function runCase(
  item: Case,
  run: number,
  connect: () => { generate: Agent.Generate; calls: readonly Call[] },
): Promise<Run> {
  const client = connect()
  const base = { id: item.id, kind: item.kind, adversarial: item.adversarial, run }

  try {
    const output = { ...(await invoke(item, client.generate)), raw: client.calls.map((call) => call.reply) }
    const latency = client.calls.reduce((sum, call) => sum + call.latencyMs, 0)

    const results: Result[] = [
      ...check(item.rules, output),
      ...contract(item.kind, refs(item), output),
      {
        dimension: "latency",
        level: "system",
        why: `fits the ${budgets[item.kind]} ms budget for ${item.kind}`,
        pass: latency <= budgets[item.kind],
        detail: `${latency} ms`,
      },
    ]

    const fields = output.minutes === undefined ? output.fields : { ...output.fields, minutes: String(output.minutes) }

    return {
      ...base,
      pass: results.every((result) => result.pass || result.level === "model"),
      results,
      calls: client.calls.map(({ reply: _, ...call }) => call),
      output: fields,
      model: output.model.fields,
      issues: output.issues,
      raw: output.raw,
    }
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause)

    return {
      ...base,
      pass: false,
      results: [{ dimension: "format", level: "system", why: "the call completes", pass: false, detail: error }],
      calls: client.calls.map(({ reply: _, ...call }) => call),
      output: {},
      issues: [],
      raw: client.calls.map((call) => call.reply),
      error,
    }
  }
}

/** Pass counts per dimension at one level, counting each check of each run. */
export function byDimension(runs: readonly Run[], level: Level) {
  const totals = new Map<Dimension, { pass: number; total: number }>()

  for (const result of runs.flatMap((run) => run.results).filter((result) => result.level === level)) {
    const entry = totals.get(result.dimension) ?? { pass: 0, total: 0 }
    totals.set(result.dimension, { pass: entry.pass + (result.pass ? 1 : 0), total: entry.total + 1 })
  }

  return totals
}

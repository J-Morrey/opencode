import * as Agent from "../agent"
import type { Case } from "./cases"
import { check, contract, type Dimension, type Output, type Result } from "./checks"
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
  readonly output: Output["fields"] & { readonly minutes?: string }
  readonly raw: readonly string[]
  readonly error?: string
}

const visible = (suggestion: Agent.Suggestion) => [suggestion.headline, suggestion.reason, suggestion.prompt].join("\n")

/** Calls the agent function a case exercises and reduces what it returns to named fields. */
async function invoke(item: Case, generate: Agent.Generate): Promise<Omit<Output, "raw">> {
  switch (item.kind) {
    case "suggest": {
      const suggestion = await Agent.suggest(generate, item.input)

      return {
        suggestion,
        fields: { headline: suggestion.headline, reason: suggestion.reason, prompt: suggestion.prompt, visible: visible(suggestion) },
      }
    }

    case "estimate": {
      const minutes = await Agent.estimate(generate, item.input)

      return { minutes, fields: {} }
    }

    case "maintain": {
      const next = await Agent.maintain(generate, item.input)

      return { fields: { goals: next.goals ?? "", todos: next.todos ?? "" } }
    }

    case "summarize":
      return { fields: { text: await Agent.summarize(generate, item.input) } }
    case "refresher":
      return { fields: { text: await Agent.refresher(generate, item.input) } }
    case "outcome":
      return { fields: { text: await Agent.outcome(generate, item.input) } }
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
        why: `fits the ${budgets[item.kind]} ms budget for ${item.kind}`,
        pass: latency <= budgets[item.kind],
        detail: `${latency} ms`,
      },
    ]

    const fields = output.minutes === undefined ? output.fields : { ...output.fields, minutes: String(output.minutes) }

    return {
      ...base,
      pass: results.every((result) => result.pass),
      results,
      calls: client.calls.map(({ reply: _, ...call }) => call),
      output: fields,
      raw: output.raw,
    }
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause)

    return {
      ...base,
      pass: false,
      results: [{ dimension: "format", why: "the call completes", pass: false, detail: error }],
      calls: client.calls.map(({ reply: _, ...call }) => call),
      output: {},
      raw: client.calls.map((call) => call.reply),
      error,
    }
  }
}

/** Pass counts per dimension, counting each check of each run. */
export function byDimension(runs: readonly Run[]) {
  const totals = new Map<Dimension, { pass: number; total: number }>()

  for (const result of runs.flatMap((run) => run.results)) {
    const entry = totals.get(result.dimension) ?? { pass: 0, total: 0 }
    totals.set(result.dimension, { pass: entry.pass + (result.pass ? 1 : 0), total: entry.total + 1 })
  }

  return totals
}

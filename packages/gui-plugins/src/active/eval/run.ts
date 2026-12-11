/**
 * Runs the Active Mode eval suite against a live model, without the desktop app.
 *
 *   bun src/active/eval/run.ts [--endpoint URL] [--model ID] [--repeat N] [--only ID,ID] [--thinking] [--out DIR]
 *
 * Defaults: the lab's Qwen server through its SSH tunnel (http://127.0.0.1:8100/v1, model qwen4-35b-a3b), thinking
 * off as in the app, one run per case, results in src/active/eval/results/. ACTIVE_EVAL_ENDPOINT and ACTIVE_EVAL_MODEL
 * override the defaults.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { cases } from "./cases"
import { connect } from "./model"
import { budgets, byDimension, runCase, type Run } from "./suite"

const { values } = parseArgs({
  options: {
    endpoint: { type: "string", default: process.env["ACTIVE_EVAL_ENDPOINT"] ?? "http://127.0.0.1:8100/v1" },
    model: { type: "string", default: process.env["ACTIVE_EVAL_MODEL"] ?? "qwen4-35b-a3b" },
    repeat: { type: "string", default: "1" },
    only: { type: "string" },
    thinking: { type: "boolean", default: false },
    out: { type: "string", default: join(import.meta.dir, "results") },
  },
})

const endpoint = { url: values.endpoint, model: values.model, thinking: values.thinking, timeoutMs: 60_000 }

const repeat = Math.max(1, Number.parseInt(values.repeat, 10) || 1)

const only = values.only?.split(",").map((id) => id.trim()).filter(Boolean)

const selected = only ? cases.filter((item) => only.some((id) => item.id.includes(id))) : cases

if (selected.length === 0) {
  console.error(`No case matches --only ${values.only}`)
  process.exit(2)
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-")

mkdirSync(values.out, { recursive: true })

const logPath = join(values.out, `${stamp}.log.jsonl`)

const resultPath = join(values.out, `${stamp}.json`)

console.log(`Active Mode eval · ${selected.length} cases × ${repeat} · ${endpoint.model} at ${endpoint.url} · thinking ${endpoint.thinking ? "on" : "off"}`)

console.log(`Log: ${logPath}\n`)

const runs: Run[] = []

for (const item of selected) {
  for (let run = 1; run <= repeat; run++) {
    const result = await runCase(item, run, () => connect(endpoint))
    runs.push(result)

    // One log line per run: input size, stages that ran, latency, output, and which checks failed.
    appendFileSync(
      logPath,
      JSON.stringify({
        time: new Date().toISOString(),
        case: item.id,
        run,
        kind: item.kind,
        stages: ["input", "model", "decode", "checks"].slice(0, result.error ? 2 : 4),
        promptChars: result.calls.reduce((sum, call) => sum + call.promptChars, 0),
        replyChars: result.calls.reduce((sum, call) => sum + call.replyChars, 0),
        latencyMs: result.calls.reduce((sum, call) => sum + call.latencyMs, 0),
        attempts: result.calls.reduce((sum, call) => sum + call.attempts, 0),
        pass: result.pass,
        failed: result.results.filter((check) => !check.pass).map((check) => `${check.level}: ${check.why} (${check.detail})`),
        issues: result.issues,
        model: result.model,
        output: result.output,
        error: result.error,
      }) + "\n",
    )

    const failed = result.results.filter((check) => !check.pass)
    const latency = result.calls.reduce((sum, call) => sum + call.latencyMs, 0)
    console.log(
      `${result.pass ? "PASS" : "FAIL"}  ${item.id}${repeat > 1 ? ` #${run}` : ""}  ${latency} ms${item.adversarial ? "  [adversarial]" : ""}`,
    )

    for (const check of failed)
      console.log(`        ${check.level === "system" ? "✗" : "·"} [${check.level} ${check.dimension}] ${check.why}: ${check.detail}`)

    for (const issue of result.issues) console.log(`        → ${issue}`)
  }
}

const passed = (id: string) => runs.filter((run) => run.id === id && run.pass).length

console.log(`\nCases passing every run: ${selected.filter((item) => passed(item.id) === repeat).length}/${selected.length}`)

console.log(`Adversarial cases passing every run: ${selected.filter((item) => item.adversarial && passed(item.id) === repeat).length}/${selected.filter((item) => item.adversarial).length}`)

console.log("\nChecks passed by dimension (system = what the user sees or what is stored; model = the raw reply):")

const system = byDimension(runs, "system")

const raw = byDimension(runs, "model")

for (const [dimension, total] of system) {
  const model = raw.get(dimension)

  console.log(`  ${dimension.padEnd(13)} system ${total.pass}/${total.total}${model ? `   model ${model.pass}/${model.total}` : ""}`)
}

writeFileSync(
  resultPath,
  JSON.stringify(
    {
      endpoint,
      repeat,
      budgets,
      started: stamp,
      cases: selected.map((item) => ({
        id: item.id,
        kind: item.kind,
        description: item.description,
        adversarial: item.adversarial,
        failureMode: item.failureMode,
        passedRuns: passed(item.id),
        runs: repeat,
      })),
      dimensions: { system: Object.fromEntries(system), model: Object.fromEntries(raw) },
      runs,
    },
    null,
    2,
  ),
)

console.log(`\nResults: ${resultPath}`)

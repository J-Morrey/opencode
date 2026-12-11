import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { admissible, band, checkGoals, checkTodos, duration, estimate, formatDigest, parseJson, present, section, suggest } from "./agent"

describe("parseJson", () => {
  const Reply = Schema.Struct({ minutes: Schema.Number, why: Schema.String })

  test("reads the object inside fences and prose", () => {
    expect(parseJson('Sure:\n```json\n{"minutes": 12, "why": "tests"}\n```', Reply)).toEqual({ minutes: 12, why: "tests" })
  })

  test("returns undefined for no object, bad JSON or the wrong shape", () => {
    expect(parseJson("no json here", Reply)).toBeUndefined()
    expect(parseJson("{minutes: 12}", Reply)).toBeUndefined()
    expect(parseJson("[1, 2]", Reply)).toBeUndefined()
    expect(parseJson('{"minutes": "soon", "why": "x"}', Reply)).toBeUndefined()
  })
})

describe("section", () => {
  test("reads tagged blocks", () => {
    const text = "<goals>\n## Current goal\nX\n</goals>\n<todos>\n- [ ] a #ready\n</todos>"

    expect(section(text, "goals")).toBe("## Current goal\nX")
    expect(section(text, "todos")).toBe("- [ ] a #ready")
    expect(section(text, "other")).toBeUndefined()
  })
})

test("band follows the scope's wait windows", () => {
  expect([1, 5, 12, 30].map(band)).toEqual(["short", "medium-short", "medium", "long"])
})

test("duration", () => {
  expect([3, 90, 60 * 24 * 3].map(duration)).toEqual(["3 minutes", "2 hours", "3 days"])
})

test("formatDigest keeps the newest lines within the budget", () => {
  const lines = [
    { role: "user" as const, text: "old ".repeat(50) },
    { role: "assistant" as const, text: "middle" },
    { role: "user" as const, text: "newest" },
  ]

  expect(formatDigest(lines, 40)).toBe("AGENT: middle\nUSER: newest")
})

test("estimate falls back to 5 minutes and caps long answers", async () => {
  expect(await estimate(async () => "I cannot say", { prompt: "p", context: "" })).toBe(5)
  expect(await estimate(async () => '{"minutes": 9000}', { prompt: "p", context: "" })).toBe(240)
})

test("suggest maps unknown actions to none", async () => {
  const current = { ref: "S1", title: "t", project: "p", status: "current" as const, idleMinutes: 0, summary: "" }
  const input = { prompt: "p", minutes: 3, current, candidates: [], projects: [], currentProject: "p" }

  expect((await suggest(async () => '{"action": "dance"}', input)).action).toBe("none")
  expect(
    await suggest(
      async () => '{"action": "open_session", "session": "S2", "headline": "h", "reason": "r", "prompt": "", "refresher": true}',
      input,
    ),
  ).toEqual({ action: "open_session", session: "S2", project: undefined, headline: "h", reason: "r", prompt: "", refresher: true, confidence: "high" })
})

describe("postprocessing", () => {
  const base = { action: "open_session", session: "S2", headline: "Open S2 now", reason: "S2 is idle for the next 12 minutes.", prompt: "Ask S2 about P1", refresher: false, confidence: "high" } as const

  test("present replaces refs with titles and drops timing from what the card shows", () => {
    const shown = present(base, { S2: "Small-obstacle eval plan", P1: "lidar-obstacles" })

    expect(shown.headline).toBe("Open Small-obstacle eval plan now")
    expect(shown.reason).toBe("Small-obstacle eval plan is idle for the next.")
    expect(shown.prompt).toBe("Ask Small-obstacle eval plan about lidar-obstacles")
  })

  test("admissible refuses running, unknown and low-confidence targets", () => {
    const candidate = { ref: "S2", title: "t", project: "p", status: "running", idleMinutes: 1, summary: "" } as const
    const context = { candidates: [candidate], projects: [] }

    expect(admissible(base, context)).toEqual({ ok: false, reason: "session is running" })
    expect(admissible({ ...base, session: "S9" }, context)).toEqual({ ok: false, reason: "unknown session" })
    expect(admissible({ ...base, confidence: "low" }, context)).toEqual({ ok: false, reason: "low confidence" })
    expect(admissible({ ...base, action: "fork_session", session: undefined }, context)).toEqual({ ok: true, session: "S1" })
  })
})

describe("record checks", () => {
  const agentCopy = "- [ ] a #ready\n- [ ] b #direction\n- [ ] c #thinking\n- [ ] d #ready"

  test("puts back a line the user wrote that the update dropped", () => {
    const current = `${agentCopy}\n- [ ] my own idea #thinking`
    const result = checkTodos({ current, agentCopy, next: "- [ ] a #ready\n- [ ] b #direction" })

    expect(result.text).toBe("- [ ] a #ready\n- [ ] b #direction\n- [ ] my own idea #thinking")
    expect(result.issues).toHaveLength(1)
  })

  test("refuses an update that closes most open items at once", () => {
    const next = "- [x] a #ready\n- [x] b #direction\n- [x] c #thinking\n- [ ] d #ready"

    expect(checkTodos({ current: agentCopy, agentCopy, next }).text).toBeUndefined()
  })

  test("accepts an ordinary update", () => {
    const next = "- [x] a #ready\n- [ ] b #direction\n- [ ] c #thinking\n- [ ] d #ready"

    expect(checkTodos({ current: agentCopy, agentCopy, next })).toEqual({ text: next, issues: [] })
  })

  test("goals must keep their main section", () => {
    expect(checkGoals("## Current goal\nX").text).toBe("## Current goal\nX")
    expect(checkGoals("Project complete.").text).toBeUndefined()
  })
})

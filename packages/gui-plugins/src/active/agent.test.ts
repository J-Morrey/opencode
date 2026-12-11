import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { band, duration, estimate, formatDigest, parseJson, section, suggest } from "./agent"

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
  ).toEqual({ action: "open_session", session: "S2", project: undefined, headline: "h", reason: "r", prompt: "", refresher: true })
})

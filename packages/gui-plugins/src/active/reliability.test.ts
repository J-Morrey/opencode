import { describe, expect, test } from "bun:test"
import { InvalidRequestError, ModelNotFoundError } from "@opencode/protocol/errors"
import { BreakerOpenError, classify, createBreaker, guard, policies, TimeoutError, type CallRecord } from "./reliability"

const fast: typeof policies = {
  estimate: { timeoutMs: 50, backoffMs: [5] },
  suggest: { timeoutMs: 50, backoffMs: [5] },
  outcome: { timeoutMs: 50, backoffMs: [5] },
  refresher: { timeoutMs: 50, backoffMs: [5] },
  summarize: { timeoutMs: 30_000, backoffMs: [5, 5] },
  maintain: { timeoutMs: 30_000, backoffMs: [5, 5] },
}

const modelNotFound = new ModelNotFoundError({ providerID: "labcluster", modelID: "qwen", message: "Model not found" })

const badRequest = new InvalidRequestError({ message: "bad" })

describe("classify", () => {
  test("sorts failures into what is worth retrying", () => {
    expect(classify(modelNotFound, false)).toBe("transient")
    expect(classify(new TypeError("fetch failed"), false)).toBe("transient")
    expect(classify(new TimeoutError("slow"), false)).toBe("timeout")
    expect(classify(badRequest, false)).toBe("permanent")
    expect(classify(modelNotFound, true)).toBe("cancelled")
  })
})

describe("breaker", () => {
  test("opens after the threshold, lets one trial through after the cooldown, and closes on success", () => {
    let now = 0
    const breaker = createBreaker({ threshold: 3, cooldownMs: 1000, now: () => now })

    for (let i = 0; i < 3; i++) breaker.failure("down")
    expect(breaker.state.state).toBe("open")
    expect(() => breaker.admit()).toThrow(BreakerOpenError)

    now = 1000
    breaker.admit()
    expect(breaker.state.state).toBe("half-open")
    expect(() => breaker.admit()).toThrow(BreakerOpenError)

    breaker.success()
    expect(breaker.state).toEqual({ state: "closed", failures: 0 })
  })

  test("a failed trial opens it again", () => {
    let now = 0
    const breaker = createBreaker({ threshold: 2, cooldownMs: 1000, now: () => now })

    breaker.failure("a")
    breaker.failure("b")
    now = 1000
    breaker.admit()
    breaker.failure("c")
    expect(breaker.state.state).toBe("open")
    expect(breaker.state.retryAt).toBe(2000)
  })
})

describe("guard", () => {
  const setup = (call: (prompt: string, signal: AbortSignal) => Promise<string>) => {
    const records: CallRecord[] = []
    const breaker = createBreaker({ threshold: 3, cooldownMs: 60_000 })

    return { records, breaker, generate: guard(call, breaker, (record) => records.push(record), fast) }
  }

  test("retries a transient failure once", async () => {
    let calls = 0

    const { generate, records } = setup(async () => {
      calls += 1

      if (calls === 1) throw modelNotFound

      return "ok"
    })

    expect(await generate("suggest")("hi")).toBe("ok")
    expect(records[0]).toMatchObject({ kind: "suggest", outcome: "ok", attempts: 2, promptChars: 2, replyChars: 2 })
  })

  test("does not retry a permanent failure", async () => {
    let calls = 0

    const { generate, records } = setup(async () => {
      calls += 1
      throw badRequest
    })

    await expect(generate("suggest")("hi")).rejects.toThrow("bad")
    expect(calls).toBe(1)
    expect(records[0]?.outcome).toBe("permanent")
  })

  test("times out an interactive call without retrying it", async () => {
    let calls = 0

    const { generate, records } = setup(async () => {
      calls += 1
      await Bun.sleep(500)

      return "late"
    })

    await expect(generate("suggest")("hi")).rejects.toThrow(TimeoutError)
    expect(calls).toBe(1)
    expect(records[0]?.outcome).toBe("timeout")
  })

  test("three failed calls open the breaker, and the next call fails fast without reaching the model", async () => {
    let calls = 0

    const { generate, breaker } = setup(async () => {
      calls += 1
      throw badRequest
    })

    for (let i = 0; i < 3; i++) await generate("estimate")("hi").catch(() => undefined)
    expect(breaker.state.state).toBe("open")

    await expect(generate("estimate")("hi")).rejects.toThrow(BreakerOpenError)
    expect(calls).toBe(3)
  })
})

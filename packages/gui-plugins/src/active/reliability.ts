import { isModelNotFoundError, isProviderRequestError, isServiceUnavailableError } from "@opencode/client/promise"

/** The Active Mode model calls, each with its own time budget. */
export type CallKind = "estimate" | "suggest" | "outcome" | "refresher" | "summarize" | "maintain"

/**
 * - `interactive`: the user is looking at a spinner. A short timeout, and one retry only for a transient error, so a
 *   slow model drops the suggestion instead of showing it a minute late.
 * - `background`: record upkeep nobody waits on. A long timeout, and two retries with backoff.
 */
export const policies: Record<CallKind, { readonly timeoutMs: number; readonly backoffMs: readonly number[] }> = {
  estimate: { timeoutMs: 4000, backoffMs: [1500] },
  suggest: { timeoutMs: 6000, backoffMs: [1500] },
  outcome: { timeoutMs: 6000, backoffMs: [1500] },
  refresher: { timeoutMs: 15_000, backoffMs: [1500] },
  summarize: { timeoutMs: 30_000, backoffMs: [2000, 8000] },
  maintain: { timeoutMs: 45_000, backoffMs: [2000, 8000] },
}

/**
 * - `transient`: worth retrying: the server's model list not loaded yet ("model not found" on the first call after
 *   idle), an overloaded or unreachable provider, a dropped connection.
 * - `timeout`: the call ran past its budget. Retried only for background calls.
 * - `permanent`: retrying cannot help: bad credentials, an invalid request, a filtered reply, a missing model that
 *   stays missing (the breaker catches that case after a few tries).
 * - `cancelled`: the caller gave up, e.g. the user moved on.
 */
export type Failure = "transient" | "timeout" | "permanent" | "cancelled"

export class TimeoutError extends Error {
  override readonly name = "TimeoutError"
}

export class BreakerOpenError extends Error {
  override readonly name = "BreakerOpenError"
}

export function classify(error: Error, cancelled: boolean): Failure {
  if (cancelled) return "cancelled"

  if (error instanceof TimeoutError) return "timeout"

  if (error instanceof BreakerOpenError) return "permanent"

  if (isModelNotFoundError(error) || isServiceUnavailableError(error)) return "transient"

  if (isProviderRequestError(error))
    return error.reason === "overloaded" || error.reason === "rate_limit" || error.reason === "provider" ? "transient" : "permanent"

  // fetch() rejects with a TypeError when the server cannot be reached.
  if (error instanceof TypeError) return "transient"

  return "permanent"
}

/** What a breaker reports, for the UI and the logs. */
export interface BreakerState {
  readonly state: "closed" | "open" | "half-open"
  readonly failures: number
  /** When an open breaker lets one trial call through. */
  readonly retryAt?: number
  readonly lastError?: string
}

/**
 * Stops calling the model after `threshold` failed calls in a row, for `cooldownMs`. Then one trial call goes
 * through: success closes the breaker, failure opens it again. Cancelled calls do not count.
 */
export function createBreaker(options: { threshold: number; cooldownMs: number; now?: () => number }, onChange?: (state: BreakerState) => void) {
  const now = options.now ?? Date.now
  let state: BreakerState = { state: "closed", failures: 0 }
  let trial = false

  const set = (next: BreakerState) => {
    state = next
    onChange?.(next)
  }

  return {
    get state() {
      return state
    },
    /** Throws `BreakerOpenError` when no call may go out now. */
    admit() {
      if (state.state === "closed") return

      if (state.state === "open" && now() >= (state.retryAt ?? 0)) {
        trial = true
        set({ ...state, state: "half-open" })

        return
      }

      if (state.state === "half-open" && !trial) {
        trial = true

        return
      }

      throw new BreakerOpenError(`Active Mode model paused after ${state.failures} failed calls: ${state.lastError ?? "unknown error"}`)
    },
    success() {
      trial = false

      if (state.state !== "closed" || state.failures > 0) set({ state: "closed", failures: 0 })
    },
    failure(message: string) {
      trial = false
      const failures = state.failures + 1

      if (state.state === "half-open" || failures >= options.threshold)
        set({ state: "open", failures, retryAt: now() + options.cooldownMs, lastError: message })
      else set({ ...state, failures, lastError: message })
    },
  }
}

export type Breaker = ReturnType<typeof createBreaker>

/** One finished model call, for the `[active]` log. */
export interface CallRecord {
  readonly kind: CallKind
  readonly promptChars: number
  readonly replyChars: number
  readonly latencyMs: number
  readonly attempts: number
  readonly outcome: "ok" | Failure
  readonly error?: string
}

/** Rejects after `ms`, or when `signal` aborts first. */
function deadline(ms: number, signal: AbortSignal | undefined) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new TimeoutError(`no reply within ${ms} ms`)), ms)
  const stop = () => controller.abort(signal?.reason)

  signal?.addEventListener("abort", stop, { once: true })

  return {
    signal: controller.signal,
    done: () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", stop)
    },
  }
}

const sleep = (ms: number, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms)

    signal?.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason)), { once: true })
  })

/**
 * Wraps a raw model call with its kind's timeout and retry policy and the shared breaker, and reports each finished
 * call. Only transient failures are retried; background calls also retry timeouts.
 */
export function guard(
  call: (prompt: string, signal: AbortSignal) => Promise<string>,
  breaker: Breaker,
  report: (record: CallRecord) => void,
  table: typeof policies = policies,
) {
  return (kind: CallKind) =>
    async (prompt: string, signal?: AbortSignal): Promise<string> => {
      const policy = table[kind]
      const started = performance.now()
      let attempts = 0

      const finish = (outcome: CallRecord["outcome"], reply: string, error?: string) =>
        report({
          kind,
          promptChars: prompt.length,
          replyChars: reply.length,
          latencyMs: Math.round(performance.now() - started),
          attempts,
          outcome,
          error,
        })

      for (;;) {
        try {
          breaker.admit()
        } catch (cause) {
          finish("permanent", "", cause instanceof Error ? cause.message : String(cause))
          throw cause
        }

        attempts += 1
        const limit = deadline(policy.timeoutMs, signal)

        try {
          const reply = await Promise.race([
            call(prompt, limit.signal),
            new Promise<never>((_, reject) => limit.signal.addEventListener("abort", () => reject(limit.signal.reason), { once: true })),
          ])

          limit.done()
          breaker.success()
          finish("ok", reply)

          return reply
        } catch (cause) {
          limit.done()
          const error = cause instanceof Error ? cause : new Error(String(cause))
          const failure = classify(error, signal?.aborted === true)

          if (failure !== "cancelled") breaker.failure(error.message)

          const wait = policy.backoffMs[attempts - 1]
          const retriable = failure === "transient" || (failure === "timeout" && policy.timeoutMs >= 30_000)

          if (!retriable || wait === undefined) {
            finish(failure, "", error.message)
            throw error
          }

          await sleep(wait, signal)
        }
      }
    }
}

/**
 * A fault-injection proxy for the Active Mode model server, used for the failure-injection tests.
 *
 *   bun src/active/eval/inject.ts [--listen 8100] [--upstream http://127.0.0.1:8102]
 *
 * Move the real model tunnel to the upstream port, start this on the port the app uses, then write a mode to
 * `inject.mode` next to this file. It is read on every request:
 * - `pass`: forward unchanged
 * - `delay <ms>`: wait, then forward
 * - `error <status>`: answer with that HTTP status
 * Every request is logged to `inject.log`.
 */
import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"

const { values } = parseArgs({
  options: {
    listen: { type: "string", default: "8100" },
    upstream: { type: "string", default: "http://127.0.0.1:8102" },
  },
})

const modePath = join(import.meta.dir, "inject.mode")

const logPath = join(import.meta.dir, "inject.log")

const mode = () => {
  try {
    return readFileSync(modePath, "utf8").trim() || "pass"
  } catch {
    return "pass"
  }
}

Bun.serve({
  port: Number(values.listen),
  hostname: "127.0.0.1",
  idleTimeout: 0,
  async fetch(request) {
    const current = mode()
    const url = new URL(request.url)
    const [name, argument] = current.split(/\s+/)

    appendFileSync(logPath, `${new Date().toISOString()} ${current.padEnd(12)} ${request.method} ${url.pathname}\n`)

    if (name === "delay") await Bun.sleep(Number(argument ?? 30_000))

    if (name === "error")
      return Response.json({ error: { message: "injected failure" } }, { status: Number(argument ?? 503) })

    const reply = await fetch(`${values.upstream}${url.pathname}${url.search}`, {
      method: request.method,
      headers: request.headers,
      body: request.body,
    })

    return new Response(reply.body, { status: reply.status, headers: reply.headers })
  },
})

console.log(`Injecting on 127.0.0.1:${values.listen} → ${values.upstream}; mode file ${modePath}`)

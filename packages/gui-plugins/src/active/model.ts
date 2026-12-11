import { createMemo, createSignal, onCleanup, untrack } from "solid-js"
import { uuid } from "@opencode/util/uuid"
import { createKeyed, type ServerRef, type SessionRef, type SetupContext } from "@opencode/plugin/gui"
import type { SessionMessageInfo } from "@opencode/client/promise"
import * as Agent from "./agent"
import { createBreaker, guard, type BreakerState } from "./reliability"
import { ActiveFiles } from "./contract"
import type Active from "./index"

/** A target the user can accept: where to go and what to prefill. */
export interface Target {
  readonly action: "open_session" | "new_session" | "fork_session"
  /** The session to open or fork, by key. */
  readonly key?: string
  /** The project directory a new session runs in. */
  readonly directory?: string
  readonly server: string
  readonly name: string
  readonly prompt: string
  readonly refresher: boolean
}

/**
 * One thing Active Mode shows the user. At most one card shows at a time, picked by priority; the rest wait.
 * - `thinking`: a suggestion is on its way.
 * - `suggestion`: one useful thing to do while the session the user prompted runs.
 * - `return`: an enabled session finished while the user was elsewhere.
 * - `blocked`: an enabled session waits on an approval or a question.
 * - `refresher`: a recap of the session the user just opened.
 */
export type Card =
  | { readonly kind: "thinking"; readonly id: string; readonly origin: string }
  | {
      readonly kind: "suggestion"
      readonly id: string
      readonly origin: string
      readonly headline: string
      readonly reason: string
      readonly target: Target
      readonly ms: number
    }
  | {
      readonly kind: "return"
      readonly id: string
      readonly key: string
      readonly title: string
      readonly outcome: "succeeded" | "failed"
      readonly line?: string
      readonly finished: number
      /** Shown now even if the user is mid-task: they just sent a prompt elsewhere, a natural stopping point. */
      readonly forced: boolean
    }
  | { readonly kind: "blocked"; readonly id: string; readonly key: string; readonly title: string; readonly detail: string }
  | {
      readonly kind: "refresher"
      readonly id: string
      readonly key: string
      readonly title: string
      readonly away: number
      readonly status: "offer" | "loading" | "ready" | "failed"
      readonly text?: string
    }

const priority: Record<Card["kind"], number> = { blocked: 0, refresher: 1, return: 2, suggestion: 3, thinking: 4 }

const day = (time: number) => {
  const date = new Date(time)

  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}

/** A folder name for a path: its last segment and a short hash, so two `src` folders never share records. */
const slug = (value: string) => {
  let hash = 0

  for (const char of value) hash = (hash * 31 + char.charCodeAt(0)) >>> 0

  const base = value.split(/[\\/]/).filter(Boolean).pop() ?? "root"

  return `${base.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 40)}-${hash.toString(16)}`
}

/** Whether `dir` is `root` or inside it. */
const contains = (root: string, dir: string) => {
  const base = root.replace(/[\\/]+$/, "")

  return dir === base || dir.startsWith(base + "/") || dir.startsWith(base + "\\")
}

const projectName = (directory: string) => directory.split(/[\\/]/).filter(Boolean).pop() ?? directory

/** Where each record lives, relative to the records folder. */
export const paths = {
  goals: (project: string) => `projects/${slug(project)}/goals.md`,
  todos: (project: string) => `projects/${slug(project)}/todos.md`,
  summary: (key: string) => `sessions/${slug(key.split("\n")[0] ?? "server")}/${key.split("\n")[1] ?? key}.md`,
  // The last version the agent wrote, to tell the user's edits apart from its own.
  agent: (file: string) => file.replace(/\.md$/, ".agent.md"),
}

/** Transcript lines the agent reads, from the server's message list. */
const digest = (messages: readonly SessionMessageInfo[]): (Agent.DigestLine & { id: string })[] =>
  messages.flatMap((message): (Agent.DigestLine & { id: string })[] => {
    if (message.type === "user") return [{ id: message.id, role: "user", text: message.text.slice(0, 2000) }]

    if (message.type !== "assistant") return []

    return message.content.flatMap((part): (Agent.DigestLine & { id: string })[] => {
      if (part.type === "text" && part.text.trim()) return [{ id: message.id, role: "assistant", text: part.text.slice(0, 2000) }]

      if (part.type === "tool") return [{ id: message.id, role: "tool", text: part.name }]

      return []
    })
  })

/** Active Mode's state and behavior for one window. */
export function createActive(ctx: SetupContext<typeof Active>) {
  const settings = ctx.stores.settings
  const store = ctx.stores.sessions
  const files = ctx.main(ActiveFiles)
  const [cards, setCards] = createSignal<readonly Card[]>([])
  // Keys of sessions waiting on an approval or a question.
  // Blocker cards the user put off with Later, by card id; a new request gets a new id and shows again.
  const [snoozed, setSnoozed] = createSignal<ReadonlySet<string>>(new Set())
  // Draft or recap to deliver once the user lands in a session the user accepted.
  const arriving = new Map<string, { prompt: string; refresher: boolean }>()
  // A new session from an accepted suggestion: the next session created in this directory starts enabled.
  let enableNext: { directory: string; until: number } | undefined
  // Ends the suggestion in flight when the user prompts again.
  let suggesting: AbortController | undefined
  // Record maintenance runs one at a time, in order.
  let queue = Promise.resolve()
  // Bumps after records change, so open editors can reload.
  const [revision, setRevision] = createSignal(0)

  const enabled = () => settings.value.enabled
  const record = (key: string) => store.value.sessions[key]
  const active = (key: string) => enabled() && !!record(key)?.enabled
  const server = (id: string): ServerRef | undefined => ctx.servers.get(id)

  /** The app's own server runs the Active Mode model; another listed server is the fallback. */
  const local = () => {
    const refs = ctx.servers.list().flatMap((id) => {
      const ref = ctx.servers.get(id)

      return ref ? [ref] : []
    })

    return refs.find((ref) => ref.builtin) ?? refs.find((ref) => ref.local) ?? refs[0]
  }

  // Calls to the Active Mode model share one breaker: after 3 failed calls in a row, Active Mode pauses for a minute
  // instead of making every prompt wait on a server that is down.
  const [health, setHealth] = createSignal<BreakerState>({ state: "closed", failures: 0 })

  const breaker = createBreaker({ threshold: 3, cooldownMs: 60_000 }, (state) => {
    setHealth(state)
    console.info(`[active] model breaker ${state.state} after ${state.failures} failure(s)${state.lastError ? `: ${state.lastError}` : ""}`)
  })

  const raw = async (prompt: string, signal: AbortSignal) => {
    const target = local()

    if (!target) throw new Error("No server is available for the Active Mode model")

    const reply = await target.client.experimental.generate.text({ prompt, model: settings.value.model ?? undefined }, { signal })

    return reply.text
  }

  /** The Active Mode model, with the timeout and retry policy of one kind of call. Logs every call. */
  const generate = guard(raw, breaker, (call) =>
    (call.outcome === "ok" ? console.info : console.warn)(
      `[active] call ${call.kind} ${call.outcome} in ${call.latencyMs} ms · ${call.promptChars} chars in, ${call.replyChars} out · ${call.attempts} attempt(s)${call.error ? ` · ${call.error}` : ""}`,
    ),
  )

  /** Whether the breaker is holding calls back right now. */
  const paused = () => {
    const state = health()

    return state.state === "open" && Date.now() < (state.retryAt ?? 0)
  }

  const read = (path: string) => files.read(path).then((text) => text ?? "", () => "")
  const write = (path: string, text: string) => files.write({ path, text })

  const show = (card: Card) =>
    setCards((list) => [...list.filter((item) => !(item.kind === card.kind && "key" in item && "key" in card && item.key === card.key)), card])

  const dismiss = (id: string) => {
    if (id.startsWith("blocked:")) setSnoozed((set) => new Set([...set, id]))
    setCards((list) => list.filter((item) => item.id !== id))
  }

  const replace = (id: string, card: Card | undefined) =>
    setCards((list) => (card ? list.map((item) => (item.id === id ? card : item)) : list.filter((item) => item.id !== id)))

  // --- Session records ---------------------------------------------------------------------------------------

  /** Creates or refreshes the record of a session the user works in. Returns its key. */
  const track = (ref: SessionRef, directory?: string, project?: string) => {
    const dir = directory ?? ref.location?.directory

    if (!ref.id || !dir) return

    const info = ref.server.data.session.get(ref.id)

    // Subagent sessions belong to their parent's run.
    if (info?.parentID) return

    const existing = record(ref.key)

    // Right after a repository is first opened the app can report a stale project, such as the home folder, so
    // keep only a root that contains the session, and let a deeper one replace it once the project loads.
    const valid = project && contains(project, dir) ? project : undefined

    const root =
      existing && (!valid || !contains(existing.project, valid) || existing.project === valid)
        ? existing.project
        : (valid ?? dir)

    const title = info?.title ?? existing?.title ?? "Untitled session"

    if (existing && existing.title === title && existing.directory === dir && existing.project === root) return ref.key

    const start =
      !existing &&
      ((settings.value.projects[root] ?? false) ||
        (enableNext !== undefined && enableNext.directory === dir && enableNext.until > Date.now()))

    if (!existing && start) enableNext = undefined

    store.update((draft) => {
      const current = draft.sessions[ref.key]

      if (current) {
        current.title = title
        current.directory = dir
        current.project = root

        return
      }

      draft.sessions[ref.key] = {
        server: ref.server.id,
        id: ref.id,
        directory: dir,
        project: root,
        title,
        enabled: !!start,
        lastActive: info?.time.updated ?? Date.now(),
        summarized: "",
      }
    })

    if (!existing && start) maintain(ref.key)

    return ref.key
  }

  const touch = (key: string, patch: { lastActive?: number; refresherDay?: string }) =>
    store.update((draft) => {
      const current = draft.sessions[key]

      if (!current) return

      if (patch.lastActive !== undefined) current.lastActive = patch.lastActive

      if (patch.refresherDay !== undefined) current.refresherDay = patch.refresherDay
    })

  const status = (key: string) => {
    const item = record(key)
    const ref = item && server(item.server)

    if (!item || !ref) return "idle" as const

    if (waiting(key)) return "blocked" as const

    return ref.data.session.status(item.id) === "running" ? ("running" as const) : ("idle" as const)
  }

  /** Loads a session's newest messages when this window has not, and returns its transcript lines. */
  const transcript = async (key: string) => {
    const item = record(key)
    const ref = item && server(item.server)

    if (!item || !ref) return []

    if (ref.data.session.message.list(item.id).length === 0) await ref.data.session.message.sync(item.id).catch(() => undefined)

    return digest(ref.data.session.message.list(item.id))
  }

  // --- Record maintenance ------------------------------------------------------------------------------------

  /** Folds new conversation into the session summary, then into its project's goals and to-dos. */
  const maintain = (key: string) => {
    queue = queue.then(async () => {
      const item = untrack(() => record(key))

      if (!item?.enabled || ctx.signal.aborted) return

      const lines = await transcript(key)
      const seen = lines.findLastIndex((line) => line.id === item.summarized)
      const fresh = item.summarized && seen >= 0 ? lines.slice(seen + 1) : lines

      if (fresh.length === 0) return

      const text = Agent.formatDigest(fresh, 24_000)
      const summaryPath = paths.summary(key)
      const started = performance.now()
      const summary = await Agent.summarize(generate("summarize"), { title: item.title, previous: await read(summaryPath), lines: text })

      if (summary) await write(summaryPath, summary)

      const goalsPath = paths.goals(item.project)
      const todosPath = paths.todos(item.project)

      const [goals, todos, agentGoals, agentTodos] = await Promise.all([
        read(goalsPath),
        read(todosPath),
        read(paths.agent(goalsPath)),
        read(paths.agent(todosPath)),
      ])

      const next = await Agent.maintain(generate("maintain"), {
        project: projectName(item.project),
        session: item.title,
        goals,
        todos,
        edited: { goals: !!goals && goals !== agentGoals, todos: !!todos && todos !== agentTodos },
        lines: text,
        readme: (await files.readme(item.project).catch(() => null)) ?? "",
        today: new Date().toLocaleDateString("en-CA"),
      })

      // Write-time validation, in code: keep the user's lines, refuse mass closures and malformed goals.
      const goalsCheck = next.goals ? Agent.checkGoals(next.goals) : undefined
      const todosCheck = next.todos ? Agent.checkTodos({ current: todos, agentCopy: agentTodos, next: next.todos }) : undefined

      for (const issue of [...(goalsCheck?.issues ?? []), ...(todosCheck?.issues ?? [])])
        console.warn(`[active] record check for "${item.title}": ${issue}`)

      // A user edit made while the model worked wins: write only over what the model read.
      if (goalsCheck?.text && (await read(goalsPath)) === goals)
        await Promise.all([write(goalsPath, goalsCheck.text + "\n"), write(paths.agent(goalsPath), goalsCheck.text + "\n")])

      if (todosCheck?.text && (await read(todosPath)) === todos)
        // The agent's copy keeps the model's own text, so a restored user line still reads as the user's next time.
        await Promise.all([write(todosPath, todosCheck.text + "\n"), write(paths.agent(todosPath), (next.todos ?? "") + "\n")])

      const last = fresh.at(-1)?.id

      store.update((draft) => {
        const current = draft.sessions[key]

        if (current && last) current.summarized = last
      })
      setRevision((value) => value + 1)
      console.info(`[active] records updated for "${item.title}" in ${Math.round(performance.now() - started)} ms`)
    }).catch((cause: unknown) => console.warn("[active] record update failed", cause))
  }

  // --- After a prompt ----------------------------------------------------------------------------------------

  /** The prompt the user just sent: the newest user message, waiting briefly for it to reach this window. */
  const sentPrompt = async (key: string, since: number) => {
    const item = record(key)
    const ref = item && server(item.server)

    if (!item || !ref) return ""

    for (let waited = 0; waited < 2500; waited += 150) {
      const latest = ref.data.session.message.list(item.id).findLast((message) => message.type === "user")

      if (latest?.type === "user" && latest.time.created >= since - 5000) return latest.text

      await new Promise((resolve) => setTimeout(resolve, 150))
    }

    const fallback = ref.data.session.message.list(item.id).findLast((message) => message.type === "user")

    return fallback?.type === "user" ? fallback.text : ""
  }

  const candidates = async (origin: string) => {
    const list = Object.entries(store.value.sessions)
      .filter(([key, item]) => key !== origin && item.enabled && server(item.server))
      .toSorted(([, a], [, b]) => b.lastActive - a.lastActive)
      .slice(0, 10)

    return Promise.all(
      list.map(async ([key, item], index) => ({
        key,
        candidate: {
          ref: `S${index + 2}`,
          title: server(item.server)?.data.session.get(item.id)?.title ?? item.title,
          project: projectName(item.project),
          status: status(key),
          idleMinutes: (Date.now() - item.lastActive) / 60_000,
          summary: await read(paths.summary(key)),
        } satisfies Agent.Candidate,
      })),
    )
  }

  /** Runs when the user sends a prompt in a session (the host's prompt gate). Never delays the send. */
  const prompted = (ref: SessionRef) => {
    const here = untrack(current)
    const key = here?.key === ref.key ? track(here, here.directory, here.project?.worktree) : track(ref)

    if (!key || !active(key)) return

    const sent = Date.now()
    touch(key, { lastActive: sent })

    // A finished run elsewhere comes first: sending a prompt is a natural stopping point to hear about it.
    const waiting = untrack(cards).find((card) => card.kind === "return" && card.key !== key)

    if (waiting?.kind === "return") {
      replace(waiting.id, { ...waiting, forced: true })

      return
    }

    if (paused()) {
      console.info("[active] suggestion skipped: the Active Mode model is paused")

      return
    }

    suggesting?.abort()
    const controller = new AbortController()
    suggesting = controller
    // The whole suggestion gets 10 s; past that it no longer fits the wait it was made for.
    const expiry = AbortSignal.timeout(10_000)
    const signal = AbortSignal.any([ctx.signal, controller.signal, expiry])
    const thinking: Card = { kind: "thinking", id: uuid(), origin: key }
    setCards((list) => [...list.filter((card) => card.kind !== "thinking" && card.kind !== "suggestion"), thinking])

    void (async () => {
      const prompt = await sentPrompt(key, sent)
      const item = record(key)

      if (!item || signal.aborted) return

      const lines = await transcript(key)
      const recent = Agent.formatDigest(lines.slice(0, -1), 6000)
      // A failed estimate falls back to the middle of the scope's bands rather than dropping the suggestion.
      const minutes = await Agent.estimate(generate("estimate"), { prompt, context: recent }, signal).catch(() => 5)
      const others = await candidates(key)

      const projectDirs = [item.project, ...others.map((entry) => record(entry.key)?.project ?? "")]
        .filter((dir, index, all) => dir && all.indexOf(dir) === index)
        .slice(0, 6)

      const projects = await Promise.all(
        projectDirs.map(async (dir, index) => ({
          dir,
          context: {
            ref: `P${index + 1}`,
            name: projectName(dir),
            goals: await read(paths.goals(dir)),
            todos: await read(paths.todos(dir)),
          } satisfies Agent.ProjectContext,
        })),
      )

      const suggestion = await Agent.suggest(
        generate("suggest"),
        {
          prompt,
          minutes,
          current: {
            ref: "S1",
            title: item.title,
            project: projectName(item.project),
            status: "current",
            idleMinutes: 0,
            summary: (await read(paths.summary(key))) + (recent ? `\n\nLatest exchange:\n${recent.slice(-2500)}` : ""),
          },
          candidates: others.map((entry) => entry.candidate),
          projects: projects.map((entry) => entry.context),
          currentProject: projectName(item.project),
        },
        signal,
      )

      if (expiry.aborted) {
        console.warn("[active] suggestion dropped: no answer within 10 s")
        dismiss(thinking.id)

        return
      }

      if (signal.aborted) return

      const ms = Date.now() - sent
      console.info(
        `[active] ~${Math.round(minutes)} min estimate; suggestion "${suggestion.action}" in ${ms} ms; candidates: ${others.map((entry) => entry.candidate.title).join(" | ") || "none"}`,
        suggestion,
      )
      replace(thinking.id, resolve(key, item.server, suggestion, others, projects, ms))
    })().catch((cause: unknown) => {
      // A newer prompt replaced this suggestion; it owns the card now.
      if (controller.signal.aborted || ctx.signal.aborted) return

      console.warn(expiry.aborted ? "[active] suggestion dropped: no answer within 10 s" : "[active] suggestion failed", cause)
      dismiss(thinking.id)
    })
  }

  /** Turns the model's refs into a target the user can accept; undefined when it names nothing usable. */
  const resolve = (
    origin: string,
    serverID: string,
    suggestion: Agent.Suggestion,
    others: readonly { key: string; candidate: Agent.Candidate }[],
    projects: readonly { dir: string; context: Agent.ProjectContext }[],
    ms: number,
  ): Card | undefined => {
    const current = record(origin)

    const verdict = Agent.admissible(suggestion, {
      candidates: others.map((entry) => entry.candidate),
      projects: projects.map((entry) => entry.context),
    })

    if (!verdict.ok) {
      if (verdict.reason !== "none") console.info(`[active] suggestion not shown: ${verdict.reason}`)

      return undefined
    }

    // Leaked refs become the titles they stand for; timing leaves the headline and reason.
    const names = {
      S1: current?.title ?? "this session",
      ...Object.fromEntries(others.map((entry) => [entry.candidate.ref, entry.candidate.title])),
      ...Object.fromEntries(projects.map((entry) => [entry.context.ref, entry.context.name])),
    }

    const shown = Agent.present(suggestion, names)

    const card = (target: Target): Card => ({
      kind: "suggestion",
      id: uuid(),
      origin,
      headline: shown.headline || target.name,
      reason: shown.reason,
      target,
      ms,
    })

    if (shown.action === "fork_session") {
      const key = verdict.session === "S1" ? origin : others.find((entry) => entry.candidate.ref === verdict.session)?.key
      const item = key ? record(key) : undefined

      if (!key || !item) return

      return card({ action: "fork_session", key, server: item.server, name: item.title, prompt: shown.prompt, refresher: false })
    }

    if (shown.action === "open_session") {
      const entry = others.find((other) => other.candidate.ref === verdict.session)
      const item = entry && record(entry.key)

      if (!entry || !item) return

      return card({
        action: "open_session",
        key: entry.key,
        server: item.server,
        name: item.title,
        prompt: shown.prompt,
        refresher: shown.refresher,
      })
    }

    const project = projects.find((entry) => entry.context.ref === verdict.project)

    if (!project) return

    return card({
      action: "new_session",
      directory: project.dir,
      server: serverID,
      name: project.context.name,
      prompt: shown.prompt,
      refresher: false,
    })
  }

  /** Takes the user where an accepted suggestion points. Rechecks that the destination still qualifies. */
  const accept = async (card: Extract<Card, { kind: "suggestion" }>) => {
    dismiss(card.id)
    const target = card.target
    const ref = server(target.server)

    if (!ref) return

    if (target.action === "new_session" && target.directory) {
      enableNext = { directory: target.directory, until: Date.now() + 30 * 60_000 }
      ctx.layout.draft({ server: ref.id, directory: target.directory, prompt: target.prompt })

      return
    }

    const item = target.key ? record(target.key) : undefined

    if (!target.key || !item) return

    if (target.action === "open_session") {
      if (!item.enabled || status(target.key) === "running") {
        ctx.toast.show({ title: ctx.t("toast.unavailable"), description: item.title })

        return
      }

      arriving.set(target.key, { prompt: target.prompt, refresher: target.refresher })
      ctx.tabs.open({ server: ref.id, id: item.id }, { focus: true })

      return
    }

    // Fork: a new session with the same history, for a side discussion that leaves the original untouched.
    const forked = await ref.client.session.fork({ sessionID: item.id }).catch((cause: unknown) => {
      ctx.toast.show({ variant: "error", title: ctx.t("toast.forkFailed"), description: String(cause) })
    })

    if (!forked) return

    const key = `${ref.id}\n${forked.id}`
    store.update((draft) => {
      draft.sessions[key] = {
        server: ref.id,
        id: forked.id,
        directory: item.directory,
        project: item.project,
        title: forked.title ?? `${item.title} (fork)`,
        enabled: true,
        lastActive: Date.now(),
        summarized: "",
      }
    })
    arriving.set(key, { prompt: target.prompt, refresher: false })
    ctx.tabs.open({ server: ref.id, id: forked.id }, { focus: true })
  }

  // --- Finished runs and blockers ----------------------------------------------------------------------------

  const current = () => ctx.sessions.current()

  /**
   * A finished run may surface now: the user is home, or in a session that is not running with nothing typed. A run
   * waits while the user composes a prompt or watches their own run.
   */
  const settled = createMemo(() => {
    const session = current()

    if (!session) return true

    if (session.server.data.session.status(session.id) === "running") return false

    return !(ctx.screen.current()?.composer.text().trim() ?? "")
  })

  const finished = async (ref: ServerRef, sessionID: string, outcome: "succeeded" | "failed") => {
    const key = `${ref.id}\n${sessionID}`
    const item = record(key)

    if (!item || !active(key)) return

    touch(key, { lastActive: Date.now() })
    maintain(key)

    if (untrack(current)?.key === key) return

    const card: Extract<Card, { kind: "return" }> = {
      kind: "return",
      id: uuid(),
      key,
      title: item.title,
      outcome,
      finished: Date.now(),
      forced: false,
    }

    show(card)

    const lines = await transcript(key)
    const prompt = lines.findLast((line) => line.role === "user")?.text ?? ""
    const result = lines.findLast((line) => line.role === "assistant")?.text ?? ""
    const line = await Agent.outcome(generate("outcome"), { prompt, result }, ctx.signal).catch(() => undefined)

    if (line) setCards((list) => list.map((item) => (item.id === card.id && item.kind === "return" ? { ...item, line } : item)))
  }

  /** The approval or question a session waits on, from the server's live lists; undefined when none. */
  const waiting = (key: string) => {
    const item = record(key)
    const ref = item && server(item.server)

    if (!item || !ref) return

    const permission = ref.data.session.permission.list(item.id)?.[0]

    if (permission) return { id: permission.id, detail: `${permission.action}: ${permission.resources.join(", ")}` }

    const form = ref.data.session.form.list(item.id)?.[0]

    if (form) {
      const question = form.fields[0]

      return { id: form.id, detail: question ? `${question.title}: ${question.description ?? ""}`.trim() : form.title }
    }
  }

  /**
   * One card per enabled session that waits on the user, while the user is elsewhere. Derived from the server's
   * lists, so a request that arrived while the user was in that session still surfaces once they leave it.
   */
  const blockers = createMemo(() => {
    const here = current()?.key

    if (!enabled()) return []

    return Object.entries(store.value.sessions).flatMap(([key, item]): Card[] => {
      if (!item.enabled || key === here) return []

      const request = waiting(key)
      const id = request && `blocked:${key}:${request.id}`

      return request && id && !snoozed().has(id) ? [{ kind: "blocked", id, key, title: item.title, detail: request.detail }] : []
    })
  })

  // Notifies at once, through the user's notification settings, when an enabled session starts waiting elsewhere.
  const block = (ref: ServerRef, sessionID: string, eventID: string, detail: string) => {
    const key = `${ref.id}\n${sessionID}`
    const item = record(key)

    if (!item || !active(key) || untrack(current)?.key === key) return

    void ctx.attention.notify({
      title: ctx.t("notify.blocked", { title: item.title }),
      message: detail,
      session: { server: ref.id, id: sessionID },
      id: eventID,
    })
  }

  // Follows every listed server's run, approval and question events. Runs again when servers come and go or reconnect.
  createKeyed(
    () => ctx.servers.list().join("\n"),
    () => {
      ctx.servers.list().forEach((id) => {
        const ref = ctx.servers.get(id)

        if (!ref) return

        const data = ref.data

        const off = [
          data.on("session.execution.succeeded", (event) => void finished(ref, event.data.sessionID, "succeeded")),
          data.on("session.execution.failed", (event) => void finished(ref, event.data.sessionID, "failed")),
          data.on("permission.asked", (event) =>
            block(ref, event.data.sessionID, event.id, `${event.data.action}: ${event.data.resources.join(", ")}`),
          ),
          data.on("form.created", (event) => block(ref, event.data.form.sessionID, event.id, event.data.form.title)),
        ]

        onCleanup(() => off.forEach((stop) => stop()))
      })
    },
  )

  // --- Arriving in a session ---------------------------------------------------------------------------------

  /** Starts the recap of a session in its card. */
  const recap = async (card: Extract<Card, { kind: "refresher" }>) => {
    const item = record(card.key)

    if (!item) return

    replace(card.id, { ...card, status: "loading" })

    try {
      const lines = await transcript(card.key)

      const text = await Agent.refresher(
        generate("refresher"),
        {
          title: item.title,
          awayMinutes: card.away,
          summary: await read(paths.summary(card.key)),
          goals: await read(paths.goals(item.project)),
          lines: Agent.formatDigest(lines, 8000),
        },
        ctx.signal,
      )

      replace(card.id, { ...card, status: "ready", text })
    } catch (error) {
      console.warn("[active] refresher failed", error)
      replace(card.id, { ...card, status: "failed" })
    }
  }

  // The routed session's project can load after the session itself; refile its record once it does.
  createKeyed(
    () => {
      const session = current()

      return session?.project ? `${session.key}\n${session.project.worktree}` : undefined
    },
    () => {
      const session = untrack(current)

      if (session) track(session, session.directory, session.project?.worktree)
    },
  )

  // Each time the user lands in a session: deliver an accepted draft, clear what the visit answers, and offer the
  // day's first refresher.
  createKeyed(
    () => current()?.key,
    (key) => {
      const session = untrack(current)

      if (!session) return

      track(session, session.directory, session.project?.worktree)
      setCards((list) => list.filter((card) => !((card.kind === "return" || card.kind === "blocked") && card.key === key)))

      const pending = arriving.get(key)
      arriving.delete(key)

      const composer = untrack(() => ctx.screen.current()?.composer)

      if (pending?.prompt && composer && !composer.text().trim()) composer.setText(pending.prompt)

      const item = untrack(() => record(key))

      if (!item || !untrack(() => active(key))) return

      const today = day(Date.now())
      const away = (Date.now() - item.lastActive) / 60_000
      const due = item.refresherDay !== today && day(item.lastActive) !== today

      if (!pending?.refresher && !due) return

      touch(key, { refresherDay: today })

      const card: Extract<Card, { kind: "refresher" }> = {
        kind: "refresher",
        id: uuid(),
        key,
        title: item.title,
        away,
        status: "offer",
      }

      show(card)

      if (pending?.refresher) void recap(card)
    },
  )

  onCleanup(() => suggesting?.abort())

  /** The card on screen: the most urgent one that may show now. */
  const visible = createMemo(() => {
    const here = current()?.key

    const showable = [...blockers(), ...cards()].filter((card) => {
      if (card.kind === "return") return card.forced || settled()

      if (card.kind === "refresher") return card.key === here

      return true
    })

    return showable.toSorted((a, b) => priority[a.kind] - priority[b.kind])[0]
  })

  const setSession = (key: string, value: boolean) => {
    store.update((draft) => {
      const item = draft.sessions[key]

      if (item) item.enabled = value
    })

    if (value) maintain(key)
  }

  return {
    cards,
    visible,
    /** The model breaker's state, for the pill and the panel. */
    health,
    paused,
    revision,
    record,
    active,
    status,
    track,
    prompted,
    accept,
    recap,
    dismiss,
    setSession,
    paths,
    read,
    write: async (path: string, text: string) => {
      await write(path, text)
      setRevision((value) => value + 1)
    },
    root: () => files.root(),
    open: (key: string) => {
      const item = record(key)

      if (item) ctx.tabs.open({ server: item.server, id: item.id }, { focus: true })
    },
    /** Asks for a suggestion now, as sending a prompt does. */
    suggestNow: (ref: SessionRef) => prompted(ref),
    /** Offers a recap of a session now, whatever the day's offer did. */
    recapNow: (key: string) => {
      const item = record(key)

      if (!item) return

      const card: Extract<Card, { kind: "refresher" }> = {
        kind: "refresher",
        id: uuid(),
        key,
        title: item.title,
        away: (Date.now() - item.lastActive) / 60_000,
        status: "offer",
      }

      show(card)
      void recap(card)
    },
    maintainNow: (key: string) => maintain(key),
  }
}

export type ActiveModel = ReturnType<typeof createActive>

import { onCleanup, Show } from "solid-js"
import {
  Command,
  ComposerPill,
  createLatest,
  MenuItem,
  SettingsPage,
  Slot,
  Style,
  type MountedSession,
  type PanelTab,
  type Plugin,
} from "@opencode/plugin/gui"
import { BuiltinPanel, BuiltinPromptGate } from "@opencode/plugin/gui/builtin"
import styles from "./active.css?inline"
import ActiveCard from "./card"
import type Active from "./index"
import { createActive } from "./model"
import ActivePanel from "./panel"

/**
 * Active Mode: while an enabled session's agent works, a separate model suggests one useful next action; when a run
 * elsewhere finishes or needs the user, it offers the way back at a natural stopping point; and the first time each
 * day the user opens an enabled session, it offers a refresher.
 */
const setup: Plugin.Setup<typeof Active> = (ctx) => {
  const model = createActive(ctx)
  const settings = ctx.stores.settings
  const panelKey = `${ctx.id}:main`
  const on = (session: MountedSession) => settings.value.enabled && model.active(session.key)

  ctx.add(Style, styles)

  // Dev builds only: lets an end-to-end driver reach the plugin and the servers.
  if (import.meta.env.DEV) {
    Object.assign(globalThis, { __active: { ctx, model } })
    onCleanup(() => Object.assign(globalThis, { __active: undefined }))
  }

  // Sending a prompt starts a suggestion; it never holds the send.
  ctx.add(BuiltinPromptGate, {
    ready: (input) => {
      if (settings.value.enabled) model.prompted(input.session)
    },
  })

  ctx.add(Slot, { at: "window.bottom", render: () => <Show when={settings.value.enabled}><ActiveCard model={model} /></Show> })

  const tab: PanelTab = {
    id: "main",
    get title() {
      return ctx.t("panel.title")
    },
  }

  ctx.add(BuiltinPanel, {
    id: "main",
    region: "side",
    list: (input) => (input.open.includes("main") ? [tab] : []),
    render: (props) => <ActivePanel model={model} session={props.session} />,
  })

  ctx.add(
    MenuItem,
    (): MenuItem => ({
      menu: "session.panel",
      id: "open",
      title: ctx.t("panel.title"),
      icon: "bolt",
      order: 60,
      run: () => {
        const session = ctx.sessions.current()

        if (session) ctx.layout.open(panelKey, session, { tab: "select" })
      },
    }),
  )

  ctx.add(ComposerPill, {
    id: "active",
    order: -10,
    show: (input) => {
      if (!settings.value.enabled) return

      const session = input.session
      const enabled = on(session)

      return {
        label: enabled ? (model.paused() ? ctx.t("pill.paused") : ctx.t("pill.on")) : ctx.t("pill.off"),
        icon: "bolt",
        tone: enabled ? (model.paused() ? "warning" : "success") : undefined,
        title: model.paused() ? ctx.t("pill.pausedTitle", { error: model.health().lastError ?? "" }) : ctx.t("title"),
        rows: [
          {
            id: "toggle",
            label: enabled ? ctx.t("pill.toggleOff") : ctx.t("pill.toggleOn"),
            icon: "bolt",
            run: () => {
              const key = model.track(session, session.directory, session.project?.worktree)

              if (key) model.setSession(key, !enabled)
            },
          },
          ...(enabled
            ? [
                { id: "suggest", label: ctx.t("pill.suggest"), icon: "star" as const, run: () => model.suggestNow(session) },
                { id: "recap", label: ctx.t("pill.recap"), icon: "clock" as const, run: () => model.recapNow(session.key) },
              ]
            : []),
          {
            id: "panel",
            label: ctx.t("pill.panel"),
            icon: "layout-right",
            run: () => ctx.layout.open(panelKey, session, { tab: "select" }),
          },
        ],
      }
    },
  })

  ctx.add(
    Command,
    (): Command => ({
      id: "toggle",
      title: ctx.t("command.toggle"),
      group: ctx.t("command.category"),
      enabled: settings.value.enabled && !!ctx.sessions.current(),
      run: () => {
        const session = ctx.sessions.current()
        const key = session && model.track(session, session.directory, session.project?.worktree)

        if (session && key) model.setSession(key, !model.active(key))
      },
    }),
  )

  ctx.add(
    Command,
    (): Command => ({
      id: "suggest",
      title: ctx.t("command.suggest"),
      group: ctx.t("command.category"),
      enabled: !!ctx.sessions.current() && on(ctx.sessions.current()!),
      run: () => {
        const session = ctx.sessions.current()

        if (session) model.suggestNow(session)
      },
    }),
  )

  ctx.add(
    Command,
    (): Command => ({
      id: "recap",
      title: ctx.t("command.recap"),
      group: ctx.t("command.category"),
      enabled: !!ctx.sessions.current() && on(ctx.sessions.current()!),
      run: () => {
        const session = ctx.sessions.current()

        if (session) model.recapNow(session.key)
      },
    }),
  )

  ctx.add(SettingsPage, {
    id: "active",
    icon: "bolt",
    get title() {
      return ctx.t("title")
    },
    get entries() {
      return [{ id: "active", title: ctx.t("title"), keywords: "active mode focus suggestions refresher wait" }]
    },
    render: () => {
      const ui = ctx.ui
      const local = () => ctx.servers.list().map((id) => ctx.servers.get(id)).find((ref) => ref?.builtin)

      const models = createLatest(
        () => local()?.id,
        async (id) => {
          const ref = ctx.servers.get(id)

          return ref ? (await ref.client.model.list({ types: ["chat"] })).data : []
        },
      )

      const root = createLatest(
        () => true,
        () => model.root(),
      )

      const options = () => [
        { value: "", label: ctx.t("settings.model.default") },
        ...(models.latest ?? []).map((item) => ({ value: `${item.providerID}/${item.id}`, label: `${item.name} · ${item.providerID}` })),
      ]

      const selected = () => (settings.value.model ? `${settings.value.model.providerID}/${settings.value.model.id}` : "")

      return (
        <ui.SettingsLayout title={ctx.t("title")} description={ctx.t("description")}>
          <ui.SettingsSection>
            <ui.SettingsRow id="active" title={ctx.t("settings.enabled")} description={ctx.t("settings.enabled.description")}>
              <ui.Switch
                label={ctx.t("settings.enabled")}
                hideLabel
                checked={settings.value.enabled}
                onChange={(value) =>
                  settings.update((draft) => {
                    draft.enabled = value
                  })
                }
              />
            </ui.SettingsRow>
            <ui.SettingsRow title={ctx.t("settings.model")} description={ctx.t("settings.model.description")}>
              <ui.Select
                label={ctx.t("settings.model")}
                options={options()}
                value={selected()}
                onChange={(value) =>
                  settings.update((draft) => {
                    const slash = value.indexOf("/")
                    draft.model = slash > 0 ? { providerID: value.slice(0, slash), id: value.slice(slash + 1) } : null
                  })
                }
              />
            </ui.SettingsRow>
            <ui.SettingsRow
              title={ctx.t("settings.records")}
              description={<>{ctx.t("settings.records.description")} <code>{root.latest ?? ""}</code></>}
            >
              <ui.Button
                size="small"
                disabled={!root.latest || !ctx.desktop}
                onClick={() => {
                  const path = root.latest

                  if (path) void ctx.desktop?.reveal(path)
                }}
              >
                {ctx.t("settings.records.reveal")}
              </ui.Button>
            </ui.SettingsRow>
          </ui.SettingsSection>
        </ui.SettingsLayout>
      )
    },
  })
}

export default setup

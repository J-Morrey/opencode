import { createSignal, Show } from "solid-js"
import { createLatest, usePlugin, type MountedSession } from "@opencode/plugin/gui"
import type Active from "./index"
import type { ActiveModel } from "./model"

/** One record file, editable in place. The model's updates reload it unless the user has unsaved edits. */
function Editor(props: { model: ActiveModel; path: string; title: string; legend?: string }) {
  const ctx = usePlugin<typeof Active>()
  const ui = ctx.ui
  // The user's unsaved text; undefined while it matches the file.
  const [draft, setDraft] = createSignal<string>()
  const [saved, setSaved] = createSignal(false)

  const file = createLatest(
    () => `${props.model.revision()}\n${props.path}`,
    () => props.model.read(props.path),
  )

  const text = () => draft() ?? file.latest ?? ""

  const save = async () => {
    const next = draft()

    if (next === undefined) return

    await props.model.write(props.path, next)
    setDraft(undefined)
    setSaved(true)
    setTimeout(() => setSaved(false), 1500)
  }

  return (
    <div data-slot="active-group">
      <div data-slot="active-group-title">
        <span>{props.title}</span>
        <Show when={draft() !== undefined || saved()}>
          <ui.Button size="small" variant="ghost" disabled={draft() === undefined} onClick={() => void save()}>
            {saved() ? ctx.t("panel.saved") : ctx.t("panel.save")}
          </ui.Button>
        </Show>
      </div>
      <Show when={props.legend}>
        <p data-slot="active-muted">{props.legend}</p>
      </Show>
      <textarea
        data-slot="active-editor"
        aria-label={props.title}
        placeholder={ctx.t("panel.empty")}
        value={text()}
        onInput={(event) => setDraft(event.currentTarget.value)}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "s") {
            event.preventDefault()
            void save()
          }
        }}
      />
    </div>
  )
}

/** The Active Mode side panel of a session: its switches, actions and records. */
export default function ActivePanel(props: { model: ActiveModel; session: MountedSession }) {
  const ctx = usePlugin<typeof Active>()
  const ui = ctx.ui
  const settings = ctx.stores.settings
  const key = () => props.session.key
  const item = () => props.model.record(key())

  return (
    <div data-component="active-panel">
      <Show when={settings.value.enabled} fallback={<p data-slot="active-muted">{ctx.t("panel.disabled")}</p>}>
        <div data-slot="active-group">
          <div data-slot="active-row">
            <div>
              <div>{ctx.t("panel.session")}</div>
              <p data-slot="active-muted">{ctx.t("panel.session.description")}</p>
            </div>
            <ui.Switch
              label={ctx.t("panel.session")}
              hideLabel
              checked={!!item()?.enabled}
              disabled={!item()}
              onChange={(value) => props.model.setSession(key(), value)}
            />
          </div>
          <Show when={item()}>
            {(current) => (
              <div data-slot="active-row">
                <div>
                  <div>{ctx.t("panel.project")}</div>
                  <p data-slot="active-muted">{ctx.t("panel.project.description")}</p>
                </div>
                <ui.Switch
                  label={ctx.t("panel.project")}
                  hideLabel
                  checked={settings.value.projects[current().project] ?? false}
                  onChange={(value) =>
                    settings.update((draft) => {
                      draft.projects[current().project] = value
                    })
                  }
                />
              </div>
            )}
          </Show>
        </div>
        <Show when={item()?.enabled && item()}>
          {(current) => (
            <>
              <div data-slot="active-group">
                <div data-slot="active-group-title">{ctx.t("panel.actions")}</div>
                <div class="flex flex-wrap gap-2">
                  <ui.Button size="small" icon="bolt" onClick={() => props.model.suggestNow(props.session)}>
                    {ctx.t("pill.suggest")}
                  </ui.Button>
                  <ui.Button size="small" icon="clock" onClick={() => props.model.recapNow(key())}>
                    {ctx.t("pill.recap")}
                  </ui.Button>
                  <ui.Button size="small" icon="refresh" onClick={() => props.model.maintainNow(key())}>
                    {ctx.t("panel.update")}
                  </ui.Button>
                </div>
              </div>
              {/* Keyed by path, so switching sessions drops unsaved text of the last one. */}
              <Show when={props.model.paths.summary(key())} keyed>
                {(path) => <Editor model={props.model} path={path} title={ctx.t("panel.summary")} />}
              </Show>
              <Show when={props.model.paths.goals(current().project)} keyed>
                {(path) => <Editor model={props.model} path={path} title={ctx.t("panel.goals")} />}
              </Show>
              <Show when={props.model.paths.todos(current().project)} keyed>
                {(path) => (
                  <Editor model={props.model} path={path} title={ctx.t("panel.todos")} legend={ctx.t("panel.todos.legend")} />
                )}
              </Show>
            </>
          )}
        </Show>
      </Show>
    </div>
  )
}

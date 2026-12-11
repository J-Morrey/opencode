import { Match, Show, Switch } from "solid-js"
import { usePlugin } from "@opencode/plugin/gui"
import * as Agent from "./agent"
import type Active from "./index"
import type { ActiveModel, Card } from "./model"

/** The one card Active Mode shows at a time, at the window's lower right. */
export default function ActiveCard(props: { model: ActiveModel }) {
  const ctx = usePlugin<typeof Active>()
  const ui = ctx.ui
  const card = () => props.model.visible()

  return (
    <Show when={card()} keyed>
      {(item: Card) => (
        <div data-component="active-card" data-kind={item.kind} role="status" aria-live="polite">
          <Switch>
            <Match when={item.kind === "thinking"}>
              <ui.Loader size="small" />
              <span>{ctx.t("card.thinking")}</span>
            </Match>
            <Match when={item.kind === "suggestion" && item}>
              {(suggestion) => (
                <>
                  <span data-slot="active-eyebrow">
                    <ui.Icon name="bolt" />
                    {ctx.t("card.suggestion")} · {suggestion().target.name}
                  </span>
                  <p data-slot="active-headline">{suggestion().headline}</p>
                  <Show when={suggestion().reason}>
                    <p data-slot="active-reason">{suggestion().reason}</p>
                  </Show>
                  <Show when={suggestion().target.prompt}>
                    <p data-slot="active-draft">{suggestion().target.prompt}</p>
                  </Show>
                  <div data-slot="active-actions">
                    <ui.Button size="small" variant="ghost" onClick={() => props.model.dismiss(suggestion().id)}>
                      {ctx.t("card.notNow")}
                    </ui.Button>
                    <ui.Button
                      size="small"
                      variant="contrast"
                      onClick={() => void props.model.accept(suggestion())}
                    >
                      {suggestion().target.action === "fork_session"
                        ? ctx.t("card.fork")
                        : suggestion().target.action === "new_session"
                          ? ctx.t("card.new")
                          : ctx.t("card.open")}
                    </ui.Button>
                  </div>
                </>
              )}
            </Match>
            <Match when={item.kind === "return" && item}>
              {(done) => (
                <>
                  <span data-slot="active-eyebrow">
                    <ui.Icon name={done().outcome === "succeeded" ? "circle-check" : "circle-exclamation"} />
                    {done().outcome === "succeeded" ? ctx.t("card.return") : ctx.t("card.returnFailed")}
                  </span>
                  <p data-slot="active-headline">{done().title}</p>
                  <Show when={done().line} fallback={<ui.Loader size="small" />}>
                    <p data-slot="active-reason">{done().line}</p>
                  </Show>
                  <div data-slot="active-actions">
                    <ui.Button size="small" variant="ghost" onClick={() => props.model.dismiss(done().id)}>
                      {ctx.t("card.later")}
                    </ui.Button>
                    <ui.Button size="small" variant="contrast" onClick={() => props.model.open(done().key)}>
                      {ctx.t("card.goBack")}
                    </ui.Button>
                  </div>
                </>
              )}
            </Match>
            <Match when={item.kind === "blocked" && item}>
              {(blocked) => (
                <>
                  <span data-slot="active-eyebrow">
                    <ui.Icon name="warning" />
                    {ctx.t("card.blocked")}
                  </span>
                  <p data-slot="active-headline">{blocked().title}</p>
                  <p data-slot="active-reason">{blocked().detail}</p>
                  <div data-slot="active-actions">
                    <ui.Button size="small" variant="ghost" onClick={() => props.model.dismiss(blocked().id)}>
                      {ctx.t("card.later")}
                    </ui.Button>
                    <ui.Button size="small" variant="contrast" onClick={() => props.model.open(blocked().key)}>
                      {ctx.t("card.go")}
                    </ui.Button>
                  </div>
                </>
              )}
            </Match>
            <Match when={item.kind === "refresher" && item}>
              {(recap) => (
                <>
                  <span data-slot="active-eyebrow">
                    <ui.Icon name="clock" />
                    {ctx.t("card.refresher")} · {recap().title}
                  </span>
                  <Switch>
                    <Match when={recap().status === "offer"}>
                      <p data-slot="active-reason">
                        {ctx.t("card.refresher.offer", { away: Agent.duration(recap().away) })}
                      </p>
                      <div data-slot="active-actions">
                        <ui.Button size="small" variant="ghost" onClick={() => props.model.dismiss(recap().id)}>
                          {ctx.t("card.refresher.skip")}
                        </ui.Button>
                        <ui.Button size="small" variant="contrast" onClick={() => void props.model.recap(recap())}>
                          {ctx.t("card.refresher.yes")}
                        </ui.Button>
                      </div>
                    </Match>
                    <Match when={recap().status === "loading"}>
                      <span data-slot="active-eyebrow">
                        <ui.Loader size="small" />
                        {ctx.t("card.refresher.loading")}
                      </span>
                    </Match>
                    <Match when={recap().status === "ready" || recap().status === "failed"}>
                      <div data-slot="active-recap">
                        <Show when={recap().text} fallback={<p data-slot="active-reason">{ctx.t("card.refresher.failed")}</p>}>
                          {(text) => <ui.Markdown text={text()} />}
                        </Show>
                      </div>
                      <div data-slot="active-actions">
                        <Show when={recap().status === "failed"}>
                          <ui.Button size="small" variant="ghost" onClick={() => void props.model.recap(recap())}>
                            {ctx.t("card.retry")}
                          </ui.Button>
                        </Show>
                        <ui.Button size="small" variant="contrast" onClick={() => props.model.dismiss(recap().id)}>
                          {ctx.t("card.close")}
                        </ui.Button>
                      </div>
                    </Match>
                  </Switch>
                </>
              )}
            </Match>
          </Switch>
        </div>
      )}
    </Show>
  )
}

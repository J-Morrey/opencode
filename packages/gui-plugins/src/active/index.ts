import { Schema } from "effect"
import { Plugin, Store } from "@opencode/plugin/gui"
import en from "./i18n/en"

const ModelRef = Schema.Struct({ providerID: Schema.String, id: Schema.String })

/** Active Mode's own settings: the global switch, the Active Mode model, and each project's default for new sessions. */
export const Settings = Schema.Struct({
  enabled: Schema.Boolean,
  model: Schema.NullOr(ModelRef),
  // Project worktree → whether sessions first seen there start with Active Mode on.
  projects: Schema.Record(Schema.String, Schema.Boolean),
})

/** What Active Mode remembers about one session, by `SessionRef.key`. */
export const SessionRecord = Schema.Struct({
  server: Schema.String,
  id: Schema.String,
  directory: Schema.String,
  project: Schema.String,
  title: Schema.String,
  enabled: Schema.Boolean,
  // Last meaningful interaction: a prompt sent or a run finishing. Drives refresher length.
  lastActive: Schema.Number,
  // Local day (YYYY-MM-DD) of the last refresher offer, so it is offered once a day.
  refresherDay: Schema.optional(Schema.String),
  // Id of the last message folded into the rolling summary; empty before the first summary.
  summarized: Schema.String,
})

export default Plugin.define({
  stores: {
    settings: Store.global(Settings, { enabled: false, model: null, projects: {} }),
    sessions: Store.global(Schema.Struct({ sessions: Schema.Record(Schema.String, SessionRecord) }), { sessions: {} }),
  },
  i18n: { en },
})

import { Schema } from "effect"
import { Ipc } from "@opencode/plugin/gui"

/**
 * Active Mode's records as plain Markdown files the user can open and edit: project goals and to-dos, and each
 * session's rolling summary. They live in the app's data folder, outside every project, so the coding agent never
 * finds them. Paths are relative to that folder.
 */
export const ActiveFiles = Ipc.define({
  id: "active",
  methods: {
    /** The absolute folder that holds the records. */
    root: { output: Schema.String },
    /** A record's text; null when it does not exist yet. */
    read: { input: Schema.String, output: Schema.NullOr(Schema.String) },
    /** Writes a record, creating its folders. */
    write: { input: Schema.Struct({ path: Schema.String, text: Schema.String }) },
  },
})

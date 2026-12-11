import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { app } from "electron"
import type { Plugin } from "@opencode/plugin/gui/main"
import { ActiveFiles } from "./contract"

const setup: Plugin.MainSetup = (ctx) => {
  const root = path.join(app.getPath("userData"), "active-mode")

  // Keeps every path inside the records folder.
  const resolve = (relative: string) => {
    const absolute = path.resolve(root, relative)

    if (absolute !== root && !absolute.startsWith(root + path.sep)) throw new Error(`Outside the records folder: ${relative}`)

    return absolute
  }

  ctx.provide(ActiveFiles, {
    root: () => root,
    read: (relative) =>
      readFile(resolve(relative), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null
        throw error
      }),
    write: async (input) => {
      const file = resolve(input.path)
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, input.text, "utf8")
    },
    readme: async (project) => {
      if (!path.isAbsolute(project)) throw new Error(`Not an absolute project folder: ${project}`)

      const text = await readFile(path.join(project, "README.md"), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null
        throw error
      })

      return text === null ? null : text.slice(0, 6000)
    },
  })
}

export default setup

import { App, Modal, Notice, Setting } from "obsidian"
import { type ConfigFile, bundle, members, unpack } from "./config-files"
import type { Picks } from "./json-merge"
import { type Version } from "./model"
import type { Conflict, Decision } from "./plan"
import type { Engine } from "./engine"
import { randomId } from "./crypto"

const describe = (file: Version) =>
  file
    ? file.path +
      ((file as ConfigFile).version ? " · v" + (file as ConfigFile).version : "") +
      " · " +
      file.size.toLocaleString() +
      " bytes"
    : "Deleted"
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

function action(parent: HTMLElement, label: string, work: () => Promise<void>, primary = false) {
  const button = parent.createEl("button", { text: label, cls: primary ? "mod-cta" : "" })
  button.onclick = async () => {
    button.disabled = true
    try {
      await work()
    } catch (e) {
      new Notice(message(e), 7000)
    } finally {
      button.disabled = false
    }
  }
  return button
}

export class Review extends Modal {
  constructor(
    app: App,
    private items: Conflict[],
    private resolve: (d: Decision) => Promise<void>,
    private engine: Engine,
  ) {
    super(app)
  }
  onOpen() {
    this.modalEl.addClass("obsync-dialog")
    this.setTitle("Review changes")
    const root = this.contentEl
    root.empty()
    root.createEl("p", {
      text: "Unresolved files stay on this device. Other files continue syncing.",
      cls: "obsync-muted",
    })
    for (const c of this.items) {
      new Setting(root)
        .setName((c.local ?? c.remote)!.path)
        .setDesc(c.reason)
        .addButton((b) => b.setButtonText("Review").onClick(() => this.show(c)))
    }
  }
  private show(c: Conflict) {
    const root = this.contentEl
    root.empty()
    root.scrollTop = 0
    this.setTitle((c.local ?? c.remote)!.path)
    action(root, "‹ All changes", async () => this.onOpen())
    root.createEl("h3", { text: c.reason })
    const meta = root.createDiv({ cls: "obsync-cols" })
    for (const [label, file] of [
      ["This device", c.local],
      ["Relay", c.remote],
    ] as const) {
      const col = meta.createDiv({ cls: "obsync-card" })
      col.createEl("strong", { text: label })
      col.createEl("p", { text: describe(file) })
    }
    const apply = async (d: Decision) => {
      await this.resolve(d)
      this.close()
    }
    const path = root.createEl("input", {
      type: "text",
      cls: "obsync-path",
      attr: { "aria-label": "Destination path" },
    })
    path.value = c.path ?? (c.local ?? c.remote)!.path
    path.hidden = !c.parts || !!c.config
    if (c.issues) {
      const picks: Picks = Object.create(null)
      const format = (value: unknown) =>
        value === undefined ? "(removed)" : JSON.stringify(value, null, 2)
      for (const issue of c.issues) {
        const box = root.createDiv({ cls: "obsync-card" })
        box.createEl("strong", { text: issue.path || "Entire value" })
        const previous = box.createEl("details")
        previous.createEl("summary", { text: "Common value" })
        previous.createEl("pre", { text: format(issue.base) })
        const cols = box.createDiv({ cls: "obsync-cols" })
        const label = box.createEl("p", { cls: "obsync-muted" })
        for (const side of ["local", "remote"] as const) {
          const col = cols.createDiv()
          col.createEl("pre", { text: format(issue[side]) })
          const name = side === "local" ? "this device" : "relay"
          action(col, "Use " + name, async () => {
            picks[issue.path] = side
            box.addClass("is-reviewed")
            label.setText("Using " + name)
          })
        }
      }
      action(
        root,
        "Save merged settings",
        async () => {
          if (c.issues!.some((i) => !picks[i.path]))
            throw Error("Choose a value for each highlighted setting")
          await apply({ conflict: c, choice: "custom", picks })
        },
        true,
      )
    }
    if (c.parts) {
      const choices = new Map<number, string>()
      const total = c.parts.filter((p) => typeof p !== "string").length
      let n = 0
      const progress = root.createEl("p", { cls: "obsync-muted" })
      const update = () => {
        progress.setText(choices.size + " of " + total + " passages resolved")
      }
      update()
      c.parts.forEach((part, i) => {
        if (typeof part === "string") {
          const snippet = part.length < 500 ? part : part.slice(0, 200) + "\n…\n" + part.slice(-200)
          root.createEl("pre", { text: snippet, cls: "obsync-context" })
          return
        }
        const box = root.createDiv({ cls: "obsync-card" })
        box.createEl("strong", { text: "Passage " + ++n })
        const original = box.createEl("details")
        original.createEl("summary", { text: "Common version" })
        original.createEl("pre", { text: part.base || "(empty)" })
        const cols = box.createDiv({ cls: "obsync-cols" })
        const editor = box.createEl("textarea", {
          attr: {
            "aria-label": "Edited passage " + n,
            placeholder: "Select a version or write your own",
          },
        })
        const choose = (s: string) => {
          choices.set(i, s)
          box.addClass("is-reviewed")
          update()
        }
        editor.oninput = () => choose(editor.value)
        for (const [label, text] of [
          ["Use this device", part.local],
          ["Use relay", part.remote],
        ]) {
          const col = cols.createDiv()
          col.createEl("pre", { text: text || "(removed)" })
          action(col, label, async () => {
            editor.value = text
            choose(text)
          })
        }
        action(box, "Keep both", async () => {
          editor.value = part.local + part.remote
          choose(part.local + part.remote)
        })
      })
      action(
        root,
        c.config ? "Save merged CSS" : "Save merged note",
        async () => {
          if (choices.size !== total) throw Error("Resolve each highlighted passage first")
          const text = c
            .parts!.map((part, i) => (typeof part === "string" ? part : choices.get(i)))
            .join("")
          await apply({ conflict: c, choice: "custom", text, path: path.value })
        },
        true,
      )
    }
    root.createEl("h4", { text: "Choose an entire version" })
    const buttons = root.createDiv({ cls: "obsync-actions" })
    action(
      buttons,
      c.approval ? "Exclude on this device" : c.local ? "Keep this device" : "Confirm deletion here",
      () => apply({ conflict: c, choice: "local" }),
    )
    action(
      buttons,
      c.approval ? "Install this version" : c.remote ? "Use relay" : "Accept relay deletion",
      () => apply({ conflict: c, choice: "remote" }),
    )
    if (c.remote && c.local) {
      action(buttons, "Save relay copy separately", async () => {
        await saveCopy(this.engine, c.remote!, c.config)
      })
    }
    root.createEl("p", {
      cls: "obsync-muted",
      text: c.approval
        ? "Excluding this plugin leaves other devices unchanged. You can remove the exclusion in settings."
        : "A full version replaces all changes in this file. Saving a separate copy leaves this review open.",
    })
  }
}

async function saveCopy(engine: Engine, file: NonNullable<Version>, config = false) {
  const dir = (config ? ".obsync-recovery/" : "Recovered/") + randomId().slice(0, 8) + "/"
  const path = dir + file.path
  const bytes = await engine.relay.download(file)
  if (config && bundle(file.path)) {
    const { files } = unpack(file.path, bytes)
    for (const [i, name] of members(file.path).entries())
      if (files[i]) await engine.disk.write(dir + name, files[i]!)
    new Notice("Saved package in " + dir)
    return
  }
  await engine.disk.write(path, bytes)
  new Notice("Saved " + path)
}

export class History extends Modal {
  constructor(
    app: App,
    private engine: Engine,
  ) {
    super(app)
  }
  async onOpen() {
    this.setTitle("Recover a version")
    const root = this.contentEl
    const input = root.createEl("input", {
      type: "search",
      placeholder: "Filter by file path",
      cls: "obsync-path",
    })
    const list = root.createDiv()
    list.setText("Reading encrypted history…")
    try {
      const history = await this.engine.history()
      const draw = () => {
        list.empty()
        const entries = history.filter((e) =>
          e.file.path.toLowerCase().includes(input.value.toLowerCase()),
        )
        let offset = 0
        const more = () => {
          for (const { file, time, seq, config } of entries.slice(offset, offset + 30)) {
            new Setting(list)
              .setName((config ? "Settings · " : "") + file.path)
              .setDesc(
                new Date(time).toLocaleString() +
                  " · #" +
                  seq +
                  " · " +
                  file.size.toLocaleString() +
                  " bytes",
              )
              .addButton((b) =>
                b.setButtonText("Restore copy").onClick(async () => {
                  b.setDisabled(true)
                  try {
                    await saveCopy(this.engine, file, config)
                  } catch (e) {
                    new Notice(message(e))
                  } finally {
                    b.setDisabled(false)
                  }
                }),
              )
          }
          offset += 30
          if (entries.length > offset) {
            const button = action(list, "Show more", async () => {
              button.remove()
              more()
            })
          }
        }
        if (!entries.length) list.setText("No matching versions")
        more()
      }
      input.oninput = draw
      draw()
    } catch (e) {
      list.setText(message(e))
    }
  }
}

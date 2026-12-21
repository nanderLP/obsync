import test from "node:test"
import assert from "node:assert/strict"
import { readFile, mkdtemp, readdir, stat, rename, writeFile, mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { setTimeout as sleep } from "node:timers/promises"
import { setup } from "./helpers"
import * as fs from "node:fs/promises"
import { digest, randomId } from "../src/crypto"

async function until(condition: () => boolean | Promise<boolean>, timeout = 2500) {
  const deadline = Date.now() + timeout
  while (!(await condition())) {
    if (Date.now() > deadline) assert.fail("Timed out waiting for " + condition)
    await sleep(10)
  }
}

// Run the distributable with the Obsidian host boundary replaced, real
// filesystem calls, and requestUrl pointed at a real local HTTP relay.
test("bundle loads, reconnects, and syncs two filesystem vaults through Vault.process", async (t) => {
  const { url, token } = await setup(t)
  const key = randomId() + randomId()
  const src = await readFile("dist/obsync/main.js", "utf8")
  const exports: { exports: any } = { exports: {} }
  const notices: string[] = []
  class Plugin {
    badgeText = ""
    settings: any
    addStatusBarItem() {
      return { setText: (s: string) => (this.badgeText = s), addClass() {} }
    }
    addSettingTab(tab: any) {
      this.settings = tab
    }
    addCommand() {}
    addRibbonIcon() {}
    registerEvent() {}
    dom: Record<string, Function> = {}
    registerDomEvent(_el: unknown, name: string, fn: Function) {
      this.dom[name] = fn
    }
  }
  class MarkdownView {
    file = { path: "note.md" }
    constructor(
      public data: string,
      public draft: string,
      public save: () => Promise<void>,
    ) {}
    getMode() {
      return "source"
    }
    getViewData() {
      return this.draft
    }
  }
  let online = false
  let pauseUpload = false
  const host = {
    Plugin,
    Platform: { isMobile: false },
    requireApiVersion: () => true,
    MarkdownView,
    PluginSettingTab: class {
      hide() {}
    },
    Setting: class {
      name = ""
      setName(name: string) {
        this.name = name
        return this
      }
      setDesc() {
        return this
      }
      addButton() {
        return this
      }
      addText() {
        return this
      }
      addToggle() {
        return this
      }
    },
    Modal: class {},
    Notice: class {
      constructor(s: string) {
        notices.push(s)
      }
    },
    normalizePath: (s: string) => s,
    requestUrl: async ({ url, ...options }: any) => {
      if (!online) throw Error("offline")
      if (pauseUpload && options.method === "PUT") await until(() => !pauseUpload)
      const res = await fetch(url, options)
      return { status: res.status, arrayBuffer: await res.arrayBuffer() }
    },
  }
  let blocked = false
  const sockets = function (url: string) {
    if (blocked) throw Error("WebSocket blocked")
    return new WebSocket(url)
  }
  new Function("module", "require", "window", "document", "WebSocket", src)(
    exports,
    (name: string) => {
      if (name === "fs/promises") return fs
      assert.equal(name, "obsidian")
      return host
    },
    {
      clearTimeout,
      setTimeout: (fn: () => void, delay: number) =>
        setTimeout(fn, blocked && delay === 30000 ? 200 : delay),
    },
    {},
    sockets,
  )
  let processed = 0
  async function vault(PluginClass = exports.exports.default) {
    const dir = await mkdtemp(join(tmpdir(), "obsync-test-"))
    const file = (path: string) => join(dir, path)
    const storage = new Map()
    const adapter = {
      getFullPath: file,
      async list(path: string) {
        const entries = await readdir(file(path), { withFileTypes: true })
        const paths = (dir: boolean) =>
          entries
            .filter((e) => e.isDirectory() === dir)
            .map((e) => join(path === "/" ? "" : path, e.name))
        return { files: paths(false), folders: paths(true) }
      },
      async stat(p: string) {
        const s = await stat(file(p)).catch(() => null)
        return s && { type: "file", mtime: s.mtimeMs, ctime: s.ctimeMs, size: s.size }
      },
      async exists(p: string) {
        try {
          await stat(file(p))
          return true
        } catch {
          return false
        }
      },
      read: (p: string) => readFile(file(p), "utf8"),
      readBinary: async (p: string) => Uint8Array.from(await readFile(file(p))).buffer,
      write: (p: string, s: string) => writeFile(file(p), s),
      writeBinary: (p: string, b: ArrayBuffer) => writeFile(file(p), new Uint8Array(b)),
      mkdir: (p: string) => mkdir(file(p)),
      rename: (p: string, q: string) => rename(file(p), file(q)),
    }
    const handlers: Record<string, Function> = {}
    const on = (name: string, fn: Function) => {
      handlers[name] = fn
    }
    const open: MarkdownView[] = []
    const p = new PluginClass()
    p.app = {
      vault: {
        adapter,
        on,
        read: ({ path }: { path: string }) => adapter.read(path),
        configDir: ".obsidian",
        getFileByPath: (path: string) => ({ path }),
        process: async ({ path }: any, fn: (s: string) => string) => {
          processed++
          await adapter.write(path, fn(await adapter.read(path)))
        },
      },
      workspace: {
        on,
        getLeavesOfType: () => open.map((view) => ({ view })),
        onLayoutReady: (fn: () => void) => fn(),
      },
      loadLocalStorage: (k: string) => storage.get(k),
      saveLocalStorage: (k: string, v: unknown) => storage.set(k, v),
      secretStorage: {
        getSecret: (k: string) => storage.get(k),
        setSecret: (k: string, s: string) => storage.set(k, s),
      },
    }
    p.onload()
    p.configure(url, token, key, true)
    t.after(async () => {
      p.onunload()
      await rm(dir, { recursive: true, force: true })
    })
    return { p, adapter, handlers, open }
  }
  const a = await vault(),
    b = await vault()
  await a.adapter.write("note.md", "written offline")
  await a.adapter.mkdir(".obsidian")
  await a.adapter.write(".obsidian/private.md", "secret")

  await until(
    () =>
      a.p.status.includes("offline") &&
      b.p.status.includes("offline") &&
      a.p.live.connected &&
      b.p.live.connected,
  )
  const tab = a.p.settings
  let renders = 0
  const meter = { max: 0, value: 0, hidden: true, setAttribute() {}, removeAttribute() {} }
  const detail = {
    text: "",
    setText(s: string) {
      this.text = s
    },
  }
  tab.containerEl = {
    empty: () => renders++,
    createEl: (tag: string) => (tag === "details" ? { createEl() {} } : meter),
    createDiv: () => detail,
  }
  tab.display()
  pauseUpload = true
  online = true
  a.p.dom.online()
  b.p.dom.focus()
  await until(() => a.p.badgeText.includes("Uploading"))
  assert.equal(tab.summary.name, "Uploading 0/1 block")
  assert.equal(meter.hidden, false)
  assert.equal(meter.max, 1)
  assert.equal(meter.value, 0)
  assert.equal(detail.text, "note.md")
  assert.ok(!a.p.badgeText.includes("note.md"))
  pauseUpload = false
  await until(async () => (await b.adapter.exists("note.md")) && !b.p.running && !a.p.running)
  assert.match(tab.summary.name, /^Synced /)
  assert.equal(meter.hidden, true)
  assert.equal(detail.text, "")
  assert.equal(renders, 1)
  tab.hide()
  assert.equal(await b.adapter.read("note.md"), "written offline")
  assert.equal(await b.adapter.exists(".obsidian/private.md"), false)

  // A is idle. No manual sync or focus event on the receiving device.
  await b.adapter.write("note.md", "outside edit")
  b.handlers.modify({ path: "note.md" })
  await until(async () => (await a.adapter.read("note.md")) === "outside edit" && !a.p.running)
  assert.equal(processed, 1)
  assert.ok(a.p.due > Date.now() + 20000)

  // Leaving the editor flushes through its native save, then publishes.
  const view = new MarkdownView("outside edit", "first\nsecond", async () => {
    view.data = view.draft
    await a.adapter.write("note.md", view.data)
    a.handlers.modify(view.file)
  })
  a.open.push(view)
  a.handlers["editor-change"]({}, view)
  a.p.dom.blur()
  await until(
    async () =>
      (await b.adapter.read("note.md")) === view.data && view.data === view.draft && !b.p.running,
  )
  assert.equal(await b.adapter.read("note.md"), "first\nsecond")

  // An incoming change while A is typing must wait for that file alone.
  view.draft = "local\nsecond"
  a.handlers["editor-change"]({}, view)
  await b.adapter.write("note.md", "first\nremote")
  await b.adapter.write("other.md", "independent")
  b.handlers.modify(view.file)
  b.handlers.create({ path: "other.md" })
  await until(async () => (await a.adapter.exists("other.md")) && !a.p.running)
  assert.equal(await a.adapter.read("note.md"), "first\nsecond")
  assert.equal(view.draft, "local\nsecond")
  a.p.dom.blur()
  await until(async () => (await b.adapter.read("note.md")) === "local\nremote" && !b.p.running)
  assert.equal(await a.adapter.read("note.md"), "local\nremote")
  assert.equal(a.p.conflicts.length, 0)
  // Start typing after the original check, immediately before Vault.process.
  view.data = view.draft = "local\nremote"
  const process = a.p.app.vault.process
  a.p.app.vault.process = async (file: unknown, fn: Function) => {
    view.draft = "new unsaved draft"
    a.handlers["editor-change"]({}, view)
    await process(file, fn)
  }
  await b.adapter.write("note.md", "next version")
  b.handlers.modify(view.file)
  await until(() => view.draft === "new unsaved draft" && !a.p.running)
  assert.equal(await a.adapter.read("note.md"), "local\nremote")
  assert.equal(a.p.failures, 0)
  a.p.app.vault.process = process

  // Blurring a stale editor must not overwrite an external write.
  await a.adapter.write("note.md", "external version")
  await a.p.handoff()
  assert.equal(await a.adapter.read("note.md"), "external version")
  assert.equal(view.draft, "new unsaved draft")
  a.open.length = 0
  // A live connection may be unavailable even while HTTP works. Accelerate
  // only the 30s fallback for this third device.
  blocked = true
  const legacy = globalThis.process.env.OBSYNC_LEGACY_BUNDLE
  let ThirdPlugin = exports.exports.default
  if (legacy) {
    const previous: { exports: any } = { exports: {} }
    new Function("module", "require", "window", "document", "WebSocket", await readFile(legacy, "utf8"))(
      previous,
      () => host,
      {
        clearTimeout,
        setTimeout: (fn: () => void, delay: number) => setTimeout(fn, delay === 30000 ? 200 : delay),
      },
      {},
      sockets,
    )
    ThirdPlugin = previous.exports.default
  }
  const c = await vault(ThirdPlugin)
  await until(async () => (await c.adapter.exists("note.md")) && !c.p.running)
  assert.equal(c.p.connection(), "Polling for updates")
  await a.adapter.write("fresh.md", "fallback")
  a.handlers.create({ path: "fresh.md" })
  await until(async () => (await c.adapter.exists("fresh.md")) && !c.p.running)
  assert.equal(await c.adapter.read("fresh.md"), "fallback")
  // Exercise the same bundled settings path against real directories. The
  // third vault remains on note-only sync and must accept the extra log field.
  await until(() => !a.p.running && !b.p.running)
  blocked = false
  await a.adapter.mkdir(".obsidian/plugins")
  await a.adapter.mkdir(".obsidian/plugins/linter")
  await a.adapter.write(
    ".obsidian/plugins/linter/manifest.json",
    JSON.stringify({ id: "linter", version: "1.0.0" }),
  )
  await a.adapter.write(".obsidian/plugins/linter/main.js", "// test")
  await a.adapter.write(".obsidian/plugins/linter/data.json", '{"trim":true}')
  await a.adapter.write(".obsidian/community-plugins.json", '["obsync","linter"]')
  await b.adapter.mkdir(".obsidian")
  await b.adapter.write(".obsidian/community-plugins.json", '["obsync"]')
  const self = ".obsidian/plugins/obsync/"
  await b.adapter.mkdir(".obsidian/plugins")
  for (const [vault, version] of [
    [a, "0.4.2"],
    [b, "0.4.1"],
  ] as const) {
    await vault.adapter.mkdir(self)
    const code = "// build " + version
    const styles = "body {}"
    const obsyncBuild = await digest(JSON.stringify([version, code, styles]))
    await vault.adapter.write(self + "main.js", code)
    await vault.adapter.write(self + "styles.css", styles)
    await vault.adapter.write(
      self + "manifest.json",
      JSON.stringify({ id: "obsync", version, obsyncBuild }),
    )
  }
  const prefs = { enabled: true, disabled: [], excluded: [], approveCode: false }
  await until(() => !a.p.running && !b.p.running)
  a.p.configure(url, token, key, true, prefs)
  b.p.configure(url, token, key, true, prefs)
  await until(
    async () => (await b.adapter.exists(".obsidian/plugins/linter/data.json")) && !b.p.running,
    25000,
  )
  assert.deepEqual(JSON.parse(await b.adapter.read(".obsidian/community-plugins.json")).sort(), [
    "linter",
    "obsync",
  ])
  assert.equal(await b.adapter.read(".obsidian/plugins/linter/main.js"), "// test")
  await until(
    async () => JSON.parse(await b.adapter.read(self + "manifest.json")).version === "0.4.2",
    12000,
  )
  assert.equal(await b.adapter.read(self + "main.js"), "// build 0.4.2")
  assert.equal(await c.adapter.exists(self + "manifest.json"), false)
  assert.equal(await c.adapter.exists(".obsidian/plugins/linter/main.js"), false)
  await c.adapter.write("after-config.md", "note only")
  c.handlers.create({ path: "after-config.md" })
  await until(
    async () =>
      (await a.adapter.exists("after-config.md")) && (await b.adapter.exists("after-config.md")),
  )
  assert.ok(!notices.join("").includes(key))
})

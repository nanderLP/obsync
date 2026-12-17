import { Editors } from "./editors"
import { LiveUpdates } from "./live"
import { Notice, Plugin, PluginSettingTab, Setting, type TAbstractFile } from "obsidian"
import { Keys, randomId } from "./crypto"
import { Engine } from "./engine"
import { endpoint, transport, vaultStorage } from "./obsidian"
import type { Conflict, Decision, Rename } from "./plan"
import { Remote } from "./remote"
import { History, Review, message } from "./review"
import { Journal } from "./state"
import { check } from "./model"

type Config = { url: string; client: string; enabled: boolean }
const localKey = "obsync-config-v1",
  movesKey = "obsync-moves-v1"
export default class Obsync extends Plugin {
  config!: Config
  status = "Set up sync"
  private badge!: HTMLElement
  private engine?: Engine
  private moves: Rename[] = []
  private conflicts: Conflict[] = []
  private timer?: number
  private running = false
  private ready = false
  private due = Infinity
  private queued = Infinity
  private editors!: Editors
  private live?: LiveUpdates
  private pendingTip = -1
  private epoch = 0
  private failures = 0

  onload() {
    this.editors = new Editors(this.app)
    const saved = this.app.loadLocalStorage(localKey)
    this.config =
      saved && /^[0-9a-f]{32}$/.test(saved.client)
        ? saved
        : { url: "", client: randomId(), enabled: false }
    this.moves = this.app.loadLocalStorage(movesKey) ?? []
    this.badge = this.addStatusBarItem()
    this.badge.addClass("obsync-status")
    this.badge.onclick = () => this.review()
    this.setStatus(this.config.enabled ? "Starting" : this.config.url ? "Paused" : "Set up sync")
    this.addSettingTab(new Settings(this))
    this.addCommand({ id: "run", name: "Sync now and check all files", callback: () => this.manual() })
    this.addCommand({ id: "review", name: "Review changes", callback: () => this.review() })
    this.addCommand({ id: "history", name: "Recover a version", callback: () => this.history() })
    this.addRibbonIcon("refresh-cw", "Obsync", () =>
      this.conflicts.length ? this.review() : this.manual(),
    )
    this.app.workspace.onLayoutReady(() => {
      if (this.epoch < 0) return
      this.ready = true
      const changed = (file: TAbstractFile) => {
        if (file.path.startsWith(".")) return
        this.engine?.invalidate(file.path)
        this.schedule(250)
      }
      const vault = this.app.vault
      this.registerEvent(vault.on("create", changed))
      this.registerEvent(vault.on("modify", changed))
      this.registerEvent(vault.on("delete", changed))
      this.registerEvent(
        vault.on("rename", (file, from) => {
          if (this.config.url && !from.startsWith(".") && !file.path.startsWith(".")) {
            this.moves.push({ from, to: file.path })
            this.app.saveLocalStorage(movesKey, this.moves)
          }
          this.engine?.invalidate(from)
          changed(file)
        }),
      )
      this.registerEvent(
        this.app.workspace.on("editor-change", (_editor, info) => {
          this.editors.change(info)
          if (info.file) this.engine?.invalidate(info.file.path)
        }),
      )
      const resume = () => {
        this.live?.wake()
        this.schedule(0)
      }
      this.registerDomEvent(window, "online", resume)
      this.registerDomEvent(window, "focus", resume)
      this.registerDomEvent(window, "blur", () => void this.handoff())
      this.registerDomEvent(document, "visibilitychange", () => {
        if (document.hidden) void this.handoff()
        else resume()
      })
      this.start()
    })
  }
  onunload() {
    this.live?.stop()
    this.epoch = -1
    this.ready = false
    window.clearTimeout(this.timer)
  }

  secret(which: string) {
    return this.app.secretStorage.getSecret("obsync-" + this.config.client + "-" + which) ?? ""
  }
  configure(url: string, token: string, key: string, enabled: boolean) {
    check(!this.running, "A sync is running. Try saving again shortly.")
    url = endpoint(url.trim())
    token = token.trim()
    key = key.trim()
    check(/^[A-Za-z0-9_=-]{32,128}$/.test(token), "Use the relay access token")
    check(/^[0-9a-f]{64}$/.test(key), "Use a 64-character lowercase hex vault key")
    check(token !== key, "Use different secrets for access and encryption")
    if (this.secret("key") && key !== this.secret("key")) {
      this.config.client = randomId()
      this.moves = []
      this.app.saveLocalStorage(movesKey, [])
    }
    const prefix = "obsync-" + this.config.client + "-"
    this.app.secretStorage.setSecret(prefix + "token", token)
    this.app.secretStorage.setSecret(prefix + "key", key)
    this.config = { ...this.config, url, enabled }
    this.app.saveLocalStorage(localKey, this.config)
    this.epoch++
    this.engine = undefined
    this.conflicts = []
    this.failures = 0
    window.clearTimeout(this.timer)
    this.setStatus(enabled ? "Starting" : "Paused")
    this.start()
  }
  private start() {
    this.live?.stop()
    this.live = undefined
    this.due = this.queued = Infinity
    this.pendingTip = -1
    if (!this.ready || !this.config.enabled) return
    this.schedule(0)
    const token = this.secret("token")
    if (!token) return
    this.live = new LiveUpdates(endpoint(this.config.url), token, (seq) => {
      // A hint cannot advance the cursor. Only verified HTTP history can.
      if (seq <= (this.engine?.sequence ?? -1)) return
      if (this.running) this.pendingTip = Math.max(seq, this.pendingTip)
      else this.schedule(20)
    })
    this.live.wake()
  }
  private async handoff() {
    if (!this.ready || !this.config.enabled) return
    const epoch = this.epoch
    const active = () => epoch === this.epoch
    try {
      await this.editors.flush(active)
    } catch (e) {
      if (active()) new Notice("Obsync · Could not save before switching devices. " + message(e))
    }
    if (active()) this.schedule(0)
  }
  private setStatus(text: string) {
    this.status = text
    this.badge.setText("Obsync · " + text)
  }
  private schedule(delay: number) {
    if (!this.ready || !this.config.enabled) return
    if (this.running) {
      this.queued = Math.min(this.queued, delay)
      return
    }
    const due = Date.now() + delay
    if (this.due <= due) return
    this.due = due
    window.clearTimeout(this.timer)
    this.timer = window.setTimeout(() => void this.run().catch(() => {}), delay)
  }
  private async run(force = false, decision?: Decision) {
    check(this.ready && this.config.enabled, "Enable Obsync in settings first.")
    check(!this.running, "Sync in progress. Try again shortly.")
    const epoch = this.epoch
    const active = () => this.epoch === epoch
    window.clearTimeout(this.timer)
    this.due = Infinity
    this.running = true
    this.setStatus("Syncing…")
    let delay = 30000
    try {
      if (!this.engine) {
        const keys = await Keys.from(this.secret("key"))
        const { disk, slots, partials } = vaultStorage(
          this.app.vault,
          this.config.client,
          active,
          this.editors,
        )
        this.engine = new Engine(
          disk,
          new Remote(keys, transport(this.config.url, this.secret("token"), active), partials),
          new Journal(keys, slots),
        )
      }
      if (force && !decision) await this.editors.flush(active)
      const moves = this.moves.slice()
      const report = await this.engine.sync(moves, decision, force)
      if (!active()) return
      this.moves.splice(0, moves.length)
      this.app.saveLocalStorage(movesKey, this.moves)
      if (report.conflicts.length && !this.conflicts.length && !force)
        new Notice(
          "Obsync · Open Review changes to resolve " + report.conflicts.length + " file(s).",
          8000,
        )
      this.conflicts = report.conflicts
      if (report.recovered)
        new Notice("Obsync rebuilt damaged local state. Check for files that need review.", 9000)
      if (report.conflicts.length) this.setStatus(report.conflicts.length + " to review")
      else
        this.setStatus(report.waiting ? "Checking changes" : "Synced " + new Date().toLocaleTimeString())
      if (report.waiting) delay = 3500
      this.failures = 0
      if (decision && !report.resolved)
        throw Error("Files changed since review. Open Review changes again.")
      if (force) new Notice("Obsync · " + this.status)
    } catch (e) {
      if (!active()) return
      delay = Math.min(120000, 3000 * 2 ** Math.min(6, this.failures++))
      this.setStatus("Retrying · " + message(e).slice(0, 100))
      if (force || this.failures === 1) new Notice("Obsync · " + message(e), 7000)
      throw e
    } finally {
      this.running = false
      if (!this.failures && this.pendingTip > (this.engine?.sequence ?? -1)) delay = 0
      this.pendingTip = -1
      this.schedule(Math.min(this.queued, delay))
      this.queued = Infinity
    }
  }
  connection() {
    return !this.config.enabled
      ? "Automatic sync is off"
      : this.live?.connected
        ? "Live notifications connected"
        : "Polling for updates"
  }
  manual() {
    if (!this.config.enabled || this.running) {
      new Notice(this.status)
      return
    }
    void this.run(true).catch(() => {})
  }
  review() {
    if (!this.engine || !this.conflicts.length) {
      new Notice("Obsync · " + this.status)
      return
    }
    new Review(this.app, this.conflicts, (d) => this.run(true, d), this.engine).open()
  }
  history() {
    if (!this.engine) {
      new Notice("Start a sync first.")
      return
    }
    new History(this.app, this.engine).open()
  }
}

class Settings extends PluginSettingTab {
  constructor(private owner: Obsync) {
    super(owner.app, owner)
  }
  display() {
    const root = this.containerEl,
      p = this.owner
    root.empty()
    let { url, enabled } = p.config
    let token = p.secret("token"),
      key = p.secret("key")
    new Setting(root)
      .setName(p.status)
      .setDesc(p.connection())
      .addButton((b) => b.setButtonText("Sync now").onClick(() => p.manual()))
      .addButton((b) => b.setButtonText("Review").onClick(() => p.review()))
      .addButton((b) => b.setButtonText("History").onClick(() => p.history()))
    new Setting(root)
      .setName("Relay URL")
      .setDesc("Use a separate relay for each vault.")
      .addText((t) =>
        t
          .setPlaceholder("https://sync.example.org")
          .setValue(url)
          .onChange((s) => {
            url = s
          }),
      )
    new Setting(root)
      .setName("Access token")
      .setDesc("Matches OBSYNC_TOKEN on the server.")
      .addText((t) => {
        t.inputEl.type = "password"
        t.setValue(token).onChange((s) => {
          token = s
        })
      })
    let keyField: HTMLInputElement
    new Setting(root)
      .setName("Vault key")
      .setDesc(
        "Generate once on the first device. Store it safely and enter it on other devices. The relay cannot recover it.",
      )
      .addText((t) => {
        keyField = t.inputEl
        keyField.type = "password"
        t.setValue(key).onChange((s) => {
          key = s
        })
      })
      .addButton((b) =>
        b.setButtonText("Generate").onClick(() => {
          if (key) {
            new Notice("Clear the field first to generate a new vault key.")
            return
          }
          key = randomId() + randomId()
          keyField.value = key
          keyField.type = "text"
        }),
      )
      .addButton((b) =>
        b.setButtonText("Show").onClick(() => {
          keyField.type = keyField.type === "text" ? "password" : "text"
          b.setButtonText(keyField.type === "text" ? "Hide" : "Show")
        }),
      )
    new Setting(root)
      .setName("Automatic sync")
      .setDesc(
        "Sync visible vault files while Obsidian is running. Keep other sync services off for this vault.",
      )
      .addToggle((t) =>
        t.setValue(enabled).onChange((v) => {
          enabled = v
        }),
      )
    new Setting(root)
      .setDesc("Back up the vault before connecting. First sync combines files from both sides.")
      .addButton((b) =>
        b
          .setButtonText("Save settings")
          .setCta()
          .onClick(() => {
            try {
              p.configure(url, token, key, enabled)
              this.display()
              new Notice("Obsync settings saved")
            } catch (e) {
              new Notice(message(e))
            }
          }),
      )
  }
}

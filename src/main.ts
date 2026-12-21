import { Editors } from "./editors"
import { LiveUpdates } from "./live"
import {
  Platform,
  requireApiVersion,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  type TAbstractFile,
} from "obsidian"
import { Keys, randomId } from "./crypto"
import { Engine, type Progress } from "./engine"
import { endpoint, transport, vaultStorage } from "./obsidian"
import type { Conflict, Decision, Rename } from "./plan"
import { ConfigSync } from "./config"
import { categories, defaults, type Preferences, type Category } from "./config-files"
import { Remote, Retry } from "./remote"
import { History, Review, message } from "./review"
import { Journal } from "./state"
import { check } from "./model"

type Config = { url: string; client: string; enabled: boolean; preferences?: Preferences }
const localKey = "obsync-config-v1",
  movesKey = "obsync-moves-v1"

function describeProgress({ phase, done, total, unit = "files" }: Progress) {
  if (done === undefined) return phase + "…"
  const count = total === undefined ? String(done) : done + "/" + total
  const label = (total ?? done) === 1 ? unit.slice(0, -1) : unit
  return phase + " " + count + " " + label
}

export default class Obsync extends Plugin {
  config!: Config
  status = "Set up sync"
  private badge!: HTMLElement
  private tab!: Settings
  progress?: Progress
  private engine?: Engine
  private configuration?: ConfigSync
  private restart = false
  private restartNotified = false
  private invalid: string[] = []
  private deferred: string[] = []
  private moves: Rename[] = []
  private conflicts: Conflict[] = []
  private timer?: number
  private progressTimer?: ReturnType<typeof setInterval>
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
    this.tab = new Settings(this)
    this.addSettingTab(this.tab)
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
    clearInterval(this.progressTimer)
    this.epoch = -1
    this.ready = false
    window.clearTimeout(this.timer)
  }

  secret(which: string) {
    return this.app.secretStorage.getSecret("obsync-" + this.config.client + "-" + which) ?? ""
  }
  configure(
    url: string,
    token: string,
    key: string,
    enabled: boolean,
    preferences = this.config.preferences,
  ) {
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
    this.config = { ...this.config, url, enabled, preferences }
    this.app.saveLocalStorage(localKey, this.config)
    this.epoch++
    this.engine = undefined
    this.configuration = undefined
    this.invalid = []
    this.deferred = []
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
      if (seq <= (this.engine?.sequence ?? -1) && seq <= (this.configuration?.sequence ?? Infinity))
        return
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
  private setStatus(text: string, progress?: Progress) {
    this.status = text
    this.progress = progress
    this.badge.setText("Obsync · " + text)
    this.tab?.refreshStatus()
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
    let latest: Progress = { phase: "Preparing sync" }
    if (force || decision) this.setStatus(describeProgress(latest), latest)
    // Sample the latest event so large scans don't redraw the UI for every file.
    this.progressTimer = setInterval(() => {
      if (active() && this.progress !== latest) this.setStatus(describeProgress(latest), latest)
    }, 150)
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
        if (this.config.preferences?.enabled) {
          const vault = this.app.vault
          const configSlots = vaultStorage(
            vault,
            this.config.client + "-config-" + encodeURIComponent(vault.configDir),
            active,
            this.editors,
          ).slots
          this.configuration = new ConfigSync(
            disk,
            this.engine.relay,
            configSlots,
            { root: vault.configDir, mobile: Platform.isMobile, supports: requireApiVersion },
            this.config.preferences,
          )
        }
      }
      // Local package recovery can finish offline. If the configuration
      // directory is temporarily unwritable, note sync must still run.
      let recoveryError: unknown
      try {
        if (await this.configuration?.recover()) this.restart = true
      } catch (e) {
        recoveryError = e
      }
      if (force && !decision) await this.editors.flush(active)
      const moves = this.moves.slice()
      const report = await this.engine.sync(
        moves,
        decision?.conflict.config ? undefined : decision,
        force,
        (event) => {
          latest = event
        },
      )
      if (!active()) return
      this.moves.splice(0, moves.length)
      if (moves.length) this.app.saveLocalStorage(movesKey, this.moves)
      if (this.configuration) {
        latest = { phase: "Checking settings and plugins" }
        try {
          if (recoveryError) throw recoveryError
          const config = await this.configuration.sync(decision, force, this.engine.head)
          if (!active()) return
          report.conflicts.push(...config.conflicts)
          report.waiting ||= config.waiting
          report.resolved ||= config.resolved
          if (config.exclude && this.config.preferences) {
            this.config.preferences.excluded.push(config.exclude)
            this.app.saveLocalStorage(localKey, this.config)
          }
          this.invalid = config.invalid
          this.deferred = config.deferred
          this.restart ||= config.restart
          if (this.restart && !this.restartNotified && !config.waiting) {
            this.restartNotified = true
            const version = this.configuration.stagedVersion
            new Notice(
              version
                ? "Obsync " + version + " ready. Restart Obsidian to load the update."
                : "Obsync · Settings updated. Restart Obsidian to load all changes.",
              7000,
            )
          }
        } catch (e) {
          if (!(e instanceof Retry)) throw e
          report.waiting = true
        }
      }
      if (report.conflicts.length && !this.conflicts.length && !force)
        new Notice(
          "Obsync · Open Review changes to resolve " + report.conflicts.length + " file(s).",
          8000,
        )
      this.conflicts = report.conflicts
      if (report.recovered)
        new Notice("Obsync rebuilt damaged local state. Check for files that need review.", 9000)
      if (report.conflicts.length) this.setStatus(report.conflicts.length + " to review")
      else if (report.deferred)
        this.setStatus(
          "Continuing · " + report.deferred + (report.deferred === 1 ? " file" : " files") + " pending",
        )
      else if (this.invalid.length) this.setStatus("Check invalid settings · " + this.invalid[0])
      else if (this.deferred.length && !report.waiting)
        this.setStatus("Waiting for matching plugin version · " + this.deferred[0])
      else
        this.setStatus(
          report.waiting
            ? "Checking changes"
            : "Synced " +
                new Date().toLocaleTimeString() +
                (this.restart ? " · Restart to apply settings" : ""),
        )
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
      clearInterval(this.progressTimer)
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
  private summary?: Setting
  private meter?: HTMLProgressElement
  private detail?: HTMLElement
  constructor(private owner: Obsync) {
    super(owner.app, owner)
  }
  refreshStatus() {
    if (!this.summary || !this.meter || !this.detail) return
    const { status, progress } = this.owner
    this.summary.setName(status).setDesc(this.owner.connection())
    this.meter.hidden = !progress
    this.meter.setAttribute("aria-label", status)
    if (progress?.total) {
      this.meter.max = progress.total
      this.meter.value = progress.done ?? 0
    } else this.meter.removeAttribute("value")
    this.detail.hidden = !progress?.path
    this.detail.setText(progress?.path ?? "")
  }
  hide() {
    this.summary = undefined
    this.meter = undefined
    this.detail = undefined
    super.hide()
  }
  display() {
    const root = this.containerEl,
      p = this.owner
    root.empty()
    let { url, enabled } = p.config
    const saved = p.config.preferences ?? defaults()
    const prefs = { ...saved, disabled: [...saved.disabled], excluded: [...saved.excluded] }
    let token = p.secret("token"),
      key = p.secret("key")
    this.summary = new Setting(root)
      .addButton((b) => b.setButtonText("Sync now").onClick(() => p.manual()))
      .addButton((b) => b.setButtonText("Review").onClick(() => p.review()))
      .addButton((b) => b.setButtonText("History").onClick(() => p.history()))
    this.meter = root.createEl("progress", { cls: "obsync-progress" })
    this.detail = root.createDiv({ cls: "obsync-current-file" })
    this.refreshStatus()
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
      .setName("Sync settings and plugins")
      .setDesc(
        "Trust paired devices to install, update and enable plugin code here. Settings may contain secrets and remain in encrypted history. Includes newer Obsync releases for the next restart. Workspaces, ZotFlow reading positions and connection details stay local.",
      )
      .addToggle((t) =>
        t.setValue(prefs.enabled).onChange((v) => {
          prefs.enabled = v
        }),
      )
    const options = root.createEl("details")
    options.createEl("summary", { text: "Customize settings sync on this device" })
    for (const key of Object.keys(categories) as Category[]) {
      new Setting(options).setName(categories[key]).addToggle((t) =>
        t.setValue(!prefs.disabled.includes(key)).onChange((v) => {
          prefs.disabled = prefs.disabled.filter((k) => k !== key)
          if (!v) prefs.disabled.push(key)
        }),
      )
    }
    new Setting(options)
      .setName("Approve plugin installations and updates individually")
      .setDesc("When off, incoming compatible plugin releases install automatically.")
      .addToggle((t) =>
        t.setValue(prefs.approveCode).onChange((v) => {
          prefs.approveCode = v
        }),
      )
    new Setting(options)
      .setName("Excluded plugin IDs")
      .setDesc(
        "Comma-separated folder names. Add obsync to opt out of self-updates. Excluded plugins stay local.",
      )
      .addText((t) =>
        t.setValue(prefs.excluded.join(", ")).onChange((s) => {
          prefs.excluded = s
            .split(",")
            .map((id) => id.trim().toLowerCase())
            .filter(Boolean)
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
              p.configure(url, token, key, enabled, prefs)
              this.display()
              new Notice("Obsync settings saved")
            } catch (e) {
              new Notice(message(e))
            }
          }),
      )
  }
}

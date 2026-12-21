import { nextAudit } from "./audit"
import { decode, utf, type Bytes } from "./crypto"
import { type Disk } from "./disk"
import { type Head, canonical, check, describe, genesis, same } from "./model"
import type { Remote } from "./remote"
import type { Conflict, Decision } from "./plan"
import { Checkpoints, type Slots } from "./state"
import {
  allowed,
  selfPackage,
  localSettings,
  sharedSettings,
  hasLocalFields,
  bundle,
  category,
  manifest,
  members,
  newer,
  normalize,
  pluginId,
  roots,
  unpack,
  validateConfig,
  type Category,
  type ConfigChange,
  type ConfigFile,
  type Preferences,
} from "./config-files"
import { choose, equivalent, matches } from "./config-plan"
import { completeRelease, installUpdate } from "./update"
import { install, stage, type Step } from "./config-install"

class InvalidSettings extends Error {}
// Only decoding and structural checks are per-file failures. Adapter,
// authentication and transport errors must still abort the pass.
function parseLocal<T>(parse: () => T) {
  try {
    return parse()
  } catch {
    throw new InvalidSettings()
  }
}

type Inventory = Record<string, ConfigFile>
type Item = ConfigChange & { ops: Step[]; managed?: string[] }
type State = {
  head: Head
  generation: number
  base: Inventory
  remote: Inventory
  managed: string[]
  pending?: { receipt?: string; items: Item[] }
}
type Environment = { root: string; mobile: boolean; supports: (minimum: string) => boolean }
type Snapshot = { raw: (Bytes | null)[]; bytes?: Bytes; local: ConfigFile | null }
const set = (tree: Inventory, { path, file }: ConfigChange) => {
  if (file) tree[path] = file
  else delete tree[path]
}
const enabledPath = "community-plugins.json"
const empty = (): State => ({ head: genesis(), generation: 0, base: {}, remote: {}, managed: [] })

// This stream shares the note log, authenticated blocks and CAS, but owns
// its cursor. A client can opt in years later, or pause a single category.
export class ConfigSync {
  stagedVersion?: string
  private journal: Checkpoints<State>
  private state?: State
  private samples = new Map<string, { file: ConfigFile | null; since: number }>()
  private snapshots = new Map<string, { stamp: string; ref: ConfigFile; audit: number }>()
  private projected = new WeakMap<ConfigFile, ConfigFile | null>()
  private available = new Map<string, ReturnType<typeof manifest>>()
  private now: () => number
  private enabledCache?: { file: ConfigFile; ids: string[] }
  constructor(
    private disk: Disk,
    readonly relay: Remote,
    slots: Slots,
    private env: Environment,
    private prefs: Preferences,
    now = Date.now,
  ) {
    check(
      /^\.[^./\\][^/\\]*$/.test(env.root) && !/^\.obsync-(state|recovery)$/i.test(env.root),
      "Unsupported configuration folder",
    )
    this.journal = new Checkpoints(relay.keys, slots, "config:v1:" + env.root, empty)
    this.now = now
  }
  get sequence() {
    return this.state?.head.seq ?? -1
  }
  private physical(path: string) {
    return this.env.root + "/" + path
  }
  private compatible(f: { desktop?: boolean; minimum?: string }) {
    return !(f.desktop && this.env.mobile) && (!f.minimum || this.env.supports(f.minimum))
  }
  private async discover(state: State) {
    const paths = new Set([...roots, ...Object.keys(state.remote), ...Object.keys(state.base)])
    this.available.clear()
    const children = async (dir: string) => {
      const prefix = this.physical(dir) + "/"
      const { files, folders } = await this.disk.children!(this.physical(dir))
      return (dir === "snippets" ? files : folders)
        .filter((name) => name.startsWith(prefix))
        .map((name) => name.slice(prefix.length))
        .filter((name) => !name.includes("/"))
    }
    const on = (kind: Category) => !this.prefs.disabled.includes(kind)
    if (on("plugins") || on("enabled") || on("data")) {
      for (const id of await children("plugins")) {
        if (!pluginId(id) || this.prefs.excluded.includes(canonical(id))) continue
        const prefix = "plugins/" + id + "/"
        const raw = await this.disk.read(this.physical(prefix + "manifest.json"))
        if (!raw) continue
        const path = prefix + "package"
        try {
          const info = manifest(path, decode(raw))
          if (!this.compatible(info)) continue
          this.available.set(id, info)
          paths.add(path)
          paths.add(prefix + "data.json")
        } catch {
          paths.add(path)
        }
      }
    }
    if (on("themes"))
      for (const name of await children("themes")) paths.add("themes/" + name + "/package")
    if (on("snippets")) for (const name of await children("snippets")) paths.add("snippets/" + name)
    const result = [...paths].filter((path) => allowed(path, this.prefs))
    if (this.disk.replace && on("plugins") && !this.prefs.excluded.includes("obsync"))
      result.push(selfPackage)
    const names = new Set<string>()
    for (const path of result) {
      check(!names.has(canonical(path)), "Configuration name collision: " + path)
      names.add(canonical(path))
    }
    return result
  }

  // A pre-upgrade checkpoint may include local fields. If only those
  // differ, retain its real relay reference until a shared setting changes.
  private async baseline(path: string, local: ConfigFile | null, base?: ConfigFile) {
    if (
      !base ||
      !hasLocalFields(path) ||
      equivalent(local, base) ||
      base.version !== this.available.get(path.split("/")[1])?.version
    )
      return local
    let projected = this.projected.get(base)
    if (projected === undefined) {
      const shared = sharedSettings(path, await this.relay.download(base))
      projected = shared && { ...(await describe(this.relay.keys, path, shared)), version: base.version }
      this.projected.set(base, projected)
    }
    return equivalent(local, projected) ? base : local
  }

  private async snapshot(path: string, state: State, force: boolean): Promise<Snapshot> {
    const files = members(path).map((p) => this.physical(p))
    let stamp = ""
    if (path !== enabledPath && this.disk.stamp) {
      const stamps = await Promise.all(files.map((p) => this.disk.stamp!(p)))
      if (!force && !state.base[path] && !state.remote[path] && stamps.every((s) => s === null)) {
        this.snapshots.delete(path)
        return { raw: [], local: null }
      }
      stamp = JSON.stringify(stamps)
      const cached = this.snapshots.get(path)
      if (
        !force &&
        cached?.stamp === stamp &&
        this.now() < cached.audit &&
        (category(path) !== "data" ||
          cached.ref.version === this.available.get(path.split("/")[1])?.version) &&
        equivalent(cached.ref, state.base[path] ?? null) &&
        equivalent(cached.ref, state.remote[path] ?? null)
      )
        return { raw: [], local: cached.ref }
    }
    const raw = await Promise.all(files.map((p) => this.disk.read(p)))
    if (raw.every((b) => b === null) && path !== enabledPath) {
      this.snapshots.delete(path)
      return { raw, local: null }
    }
    let bytes: Bytes,
      info: Partial<ConfigFile> = {}
    if (bundle(path)) {
      bytes = parseLocal(() => utf(JSON.stringify(raw.map((b) => (b === null ? null : decode(b))))))
      info = parseLocal(() => unpack(path, bytes).info)
      if (path === selfPackage && !(await completeRelease(raw))) throw new InvalidSettings()
    } else if (path === enabledPath) {
      const ids: string[] = parseLocal(() => JSON.parse(decode(normalize(path, raw[0] ?? utf("[]")))))
      const previous = state.base[path]
      if (previous && !same(previous, this.enabledCache?.file ?? null)) {
        this.enabledCache = {
          file: previous,
          ids: JSON.parse(decode(await this.relay.download(previous))),
        }
      }
      const old = previous ? this.enabledCache!.ids : []
      // Missing/incompatible/excluded plugins have no vote on this device.
      const active = ids.filter((id) => this.available.has(id))
      for (const id of old) {
        if (this.available.has(id) && state.managed.includes(id)) continue
        const pkg = "plugins/" + id + "/package"
        // A confirmed local uninstall also removes its shared activation.
        // An unsupported, excluded or never-installed plugin gets no vote.
        if (
          state.managed.includes(id) &&
          state.base[pkg] &&
          allowed(pkg, this.prefs) &&
          !(await this.disk.read(this.physical("plugins/" + id + "/manifest.json")))
        )
          continue
        active.push(id)
      }
      bytes = normalize(path, utf(JSON.stringify(active)))
    } else {
      const shared = parseLocal(() => sharedSettings(path, raw[0]!))
      if (!shared) {
        this.snapshots.delete(path)
        return { raw, local: await this.baseline(path, null, state.base[path]) }
      }
      bytes = shared
      if (category(path) === "data") info.version = this.available.get(path.split("/")[1])!.version
    }
    const local = { ...(await describe(this.relay.keys, path, bytes)), ...info }
    parseLocal(() => validateConfig({ path, file: local }, path === selfPackage))
    const ref = await this.baseline(path, local, state.base[path])
    if (stamp && ref) this.snapshots.set(path, { stamp, ref, audit: nextAudit(path, this.now()) })
    return { raw, bytes, local: ref }
  }

  private stable(path: string, local: ConfigFile | null) {
    const last = this.samples.get(path),
      now = this.now()
    if (!last || !equivalent(last.file, local)) {
      this.samples.set(path, { file: local, since: now })
      return false
    }
    return now - last.since >= 3000
  }
  private async apply(state: State) {
    let restart = false,
      waiting = false
    for (const item of state.pending!.items) {
      if (item.ops.length) {
        const installed =
          item.path === selfPackage
            ? await installUpdate(this.disk, this.relay.keys, this.env.root, item.ops)
            : await install(this.disk, this.relay.keys, item.ops)
        if (!installed) {
          waiting = true
          continue
        }
        if (item.path === selfPackage) this.stagedVersion = item.file?.version
        restart ||= !["app.json", "appearance.json", "hotkeys.json", "types.json"].includes(item.path)
        this.snapshots.delete(item.path)
      }
      set(state.base, item)
      if (item.managed) state.managed = item.managed
      this.samples.delete(item.path)
    }
    delete state.pending
    await this.journal.save(state)
    return { restart, waiting }
  }

  // Only resume a verified, already-committed installation without the relay.
  async recover() {
    try {
      const state = (this.state ??= await this.journal.load())
      if (state.pending && !state.pending.receipt) return (await this.apply(state)).restart
      return false
    } catch (e) {
      this.state = undefined
      throw e
    }
  }
  async sync(decision?: Decision, force = false, verified?: Head) {
    try {
      return await this.run(decision, force, verified)
    } catch (e) {
      this.state = undefined
      throw e
    }
  }
  private async run(decision?: Decision, force = false, verified?: Head) {
    const state = (this.state ??= await this.journal.load())
    const report = {
      conflicts: [] as Conflict[],
      waiting: false,
      restart: false,
      resolved: false,
      invalid: [] as string[],
      deferred: [] as string[],
      exclude: undefined as string | undefined,
    }
    if (force) this.snapshots.clear()
    const previous = state.head
    const receipt = state.pending?.receipt
    let acknowledged = !receipt
    if (state.pending && acknowledged) Object.assign(report, await this.apply(state))
    // The note pass just checked this exact cursor. A notification alone
    // is never enough to skip the authenticated pull.
    const current = !receipt && verified?.seq === previous.seq && verified.hash === previous.hash
    for await (const entry of current ? [] : this.relay.pull(previous)) {
      if (entry.head.seq === previous.seq + 1 && entry.head.hash === receipt) acknowledged = true
      for (const change of entry.configChanges ?? []) {
        validateConfig(change)
        set(state.remote, change)
      }
      if (entry.update) {
        const update = { path: selfPackage, file: entry.update }
        validateConfig(update, true)
        const previous = state.remote[selfPackage]
        if (!previous || newer(entry.update.version!, previous.version!) > 0) set(state.remote, update)
      }
      state.head = entry.head
    }
    if (state.pending) {
      if (acknowledged) {
        delete state.pending.receipt
        await this.journal.save(state)
        Object.assign(report, await this.apply(state))
      } else {
        delete state.pending
        await this.journal.save(state)
      }
    }
    if (!this.prefs.enabled) return report
    // A missing profile after a device or storage change is not a request
    // to remove every shared setting and every plugin.
    if (
      Object.keys(state.base).length &&
      this.disk.stamp &&
      (await this.disk.stamp(this.env.root)) === null
    ) {
      this.samples.clear()
      report.invalid.push(this.env.root)
      return report
    }
    const paths = await this.discover(state)
    const items: Item[] = [],
      changes: ConfigChange[] = []
    const uploads: { file: ConfigFile; data: Bytes }[] = []
    const managed = [...this.available.keys()].sort()
    const membershipChanged = JSON.stringify(managed) !== JSON.stringify(state.managed)
    let batchBytes = 0
    for (const path of paths) {
      const kind = category(path)!,
        id = path.split("/")[1]
      const base = state.base[path] ?? null,
        remote = state.remote[path] ?? null
      if (kind === "data" && !this.available.has(id)) continue
      if (bundle(path) && remote && !this.compatible(remote)) continue
      let snapshot: Snapshot
      try {
        snapshot = await this.snapshot(path, state, force)
      } catch (e) {
        if (e instanceof InvalidSettings) {
          report.invalid.push(path)
          this.samples.delete(path)
          continue
        }
        throw e
      }
      const { local, bytes, raw } = snapshot
      if (path === selfPackage && !local) continue
      if (local && !this.compatible(local)) continue
      if (
        path === selfPackage &&
        remote &&
        local &&
        !equivalent(local, remote) &&
        newer(local.version!, remote.version!) === 0
      ) {
        report.invalid.push("Obsync builds differ at the same version. Install a newer build.")
        continue
      }
      if (kind === "data" && remote) {
        const version = this.available.get(id)!.version
        // A release can migrate its data. Never install settings from a
        // different release or merge documents from two different schemas.
        if (
          version !== remote.version &&
          !(newer(version, remote.version!) > 0 && equivalent(base, remote) && local)
        ) {
          if (
            !equivalent(
              state.remote["plugins/" + id + "/package"] ?? null,
              state.base["plugins/" + id + "/package"] ?? null,
            )
          )
            continue
          report.deferred.push(path)
          continue
        }
      }
      const refresh = path === enabledPath && membershipChanged
      if (equivalent(local, base) && equivalent(remote, base) && !refresh) {
        this.samples.delete(path)
        continue
      }
      // Never publish the empty list of a new, unconfigured device.
      if (path === enabledPath && !base && !remote && !managed.length) continue
      if (equivalent(local, base) || equivalent(local, remote)) this.samples.delete(path)
      else if (!this.stable(path, local)) {
        report.waiting = true
        continue
      }
      const input = { path, base, local, remote, bytes, approveCode: this.prefs.approveCode }
      if (matches(input, decision) && decision?.conflict.approval && decision.choice === "local") {
        report.exclude = canonical(id)
        report.resolved = true
        continue
      }
      const selected = await choose(input, this.relay, decision)
      if ("reason" in selected) {
        report.conflicts.push(selected)
        continue
      }
      const { file } = selected
      if (items.length >= 256 || (items.length && batchBytes + (file?.size ?? 0) > 32 * 1024 * 1024)) {
        report.waiting = true
        break
      }
      batchBytes += file?.size ?? 0
      if (matches(input, decision)) report.resolved = true
      let ops: Step[] = []
      if (!same(file, local) || refresh) {
        let after: (Bytes | null)[]
        if (!file) after = raw.map((before) => localSettings(path, null, before))
        else {
          const data = selected.data ?? (await this.relay.download(file))
          if (bundle(path)) {
            const pkg = unpack(path, data)
            check(this.compatible(pkg.info) && pkg.info.version === file.version, "Incompatible package")
            if (path === selfPackage && !(await completeRelease(pkg.files))) {
              report.invalid.push("Incomplete Obsync update")
              continue
            }
            after = pkg.files
          } else if (path === enabledPath) {
            const ids: string[] = JSON.parse(decode(normalize(path, data)))
            const keep: string[] = JSON.parse(decode(raw[0] ?? utf("[]")))
            const next = [
              ...keep.filter((id) => !this.available.has(id)),
              ...ids.filter((id) => this.available.has(id)),
            ]
            after = [utf(JSON.stringify([...new Set(next)], null, 2))]
          } else after = [localSettings(path, data, raw[0])]
        }
        ops = await stage(this.disk, this.relay.keys, this.env.root, path, raw, after)
        if (ops.every((op) => same(op.before, op.after))) ops = []
      }
      items.push({ path, file, ops, managed: path === enabledPath ? managed : undefined })
      if (!equivalent(file, remote)) {
        changes.push({ path, file })
        if (file && selected.data) uploads.push({ file, data: selected.data })
      }
    }
    if (!items.length) {
      if (previous.seq !== state.head.seq) await this.journal.save(state)
      return report
    }
    const missing = await this.relay.missing(uploads.flatMap(({ file }) => file.blocks))
    for (const { file, data } of uploads) await this.relay.upload(file, missing, async () => data)
    check(!missing.size)
    const commit = changes.length ? await this.relay.prepare(state.head, [], changes) : undefined
    state.pending = { receipt: commit?.hash, items }
    await this.journal.save(state)
    if (commit) {
      await commit.publish()
      state.head = { seq: state.head.seq + 1, hash: commit.hash }
      for (const change of changes) set(state.remote, change)
      if (items.some((item) => item.ops.length)) {
        delete state.pending.receipt
        await this.journal.save(state)
      }
    }
    const applied = await this.apply(state)
    report.restart ||= applied.restart
    report.waiting ||=
      applied.waiting || items.some((i) => i.ops.length && category(i.path) === "plugins")
    return report
  }
}

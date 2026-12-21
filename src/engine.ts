import { randomId, type Bytes } from "./crypto"
import { type Disk, Scanner, inspect, applyOperation, finishSwap, Unsaved } from "./disk"
import {
  type Change,
  type FileRef,
  check,
  canonical,
  content,
  same,
  set,
  uniquePaths,
  genesis,
} from "./model"
import { match, plan, stillMatches, type Conflict, type Decision, type Rename, type Plan } from "./plan"
import { validateConfig } from "./config-files"
import { Remote, Retry } from "./remote"
import { Journal, type State, type Operation } from "./state"

export type Progress = {
  phase: string
  done?: number
  total?: number
  unit?: "files" | "blocks" | "revisions"
  path?: string
}
type Notify = (progress: Progress) => void

export interface Report {
  conflicts: Conflict[]
  updated: number
  waiting: boolean
  deferred: number
  recovered: boolean
  resolved: boolean
}
export class Engine {
  private scanner = new Scanner()
  private missing = new Map<string, number>()
  private reviews = new Map<string, Conflict>()
  private busy = false
  private state?: State
  constructor(
    readonly disk: Disk,
    readonly relay: Remote,
    private journal: Journal,
    private now = () => Date.now(),
  ) {}
  get head() {
    return this.state?.head
  }
  get sequence() {
    return this.state?.head.seq ?? -1
  }
  invalidate(path: string) {
    this.scanner.invalidate(path)
  }

  async sync(
    moves: Rename[] = [],
    decision?: Decision,
    force = false,
    notify?: Notify,
  ): Promise<Report> {
    check(!this.busy, "Sync already running")
    this.busy = true
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.run(moves, decision, force, notify)
        } catch (e) {
          this.state = undefined
          if (!(e instanceof Retry) || attempt >= 3) throw e
          force = true
        }
      }
    } finally {
      this.busy = false
    }
  }

  private async apply(state: State, notify?: Notify, prepared = new Map<string, Bytes>()) {
    let changed = false
    const operations = state.pending!.operations
    for (const [done, op] of operations.entries()) {
      const path = (op.after ?? op.before)?.path
      const total = operations.length
      notify?.({ phase: "Applying", done, total, path })
      const download = (block: number, blocks: number) =>
        notify?.(
          blocks > 1
            ? { phase: "Downloading", done: block, total: blocks, unit: "blocks", path }
            : { phase: "Downloading", done, total, path },
        )
      const applied = await applyOperation(
        this.disk,
        this.relay,
        op,
        prepared.get(op.id),
        download,
      ).catch((error) => {
        if (error instanceof Unsaved) return false
        throw error
      })
      if (applied) {
        set(state.base, op.id, op.after)
        delete state.links[op.id]
        this.reviews.delete(op.id)
      } else changed = true
      if (!same(op.before, op.after)) {
        if (op.before) this.scanner.invalidate(op.before.path)
        if (op.after) this.scanner.invalidate(op.after.path)
      }
    }
    delete state.pending
    notify?.({ phase: "Saving sync state" })
    await this.journal.save(state)
    return changed
  }

  private async run(moves: Rename[], decision: Decision | undefined, force: boolean, notify?: Notify) {
    notify?.({ phase: "Loading sync state" })
    const state = (this.state ??= await this.journal.load())
    if (state.pending)
      for (const op of state.pending.operations) await finishSwap(this.disk, this.relay.keys, op)
    const previous = state.head
    const receipt = state.pending?.receipt
    let acknowledged = !receipt
    notify?.({ phase: "Checking relay" })
    const history = (done: number, total: number) =>
      notify?.({ phase: "Reading history", done, total, unit: "revisions" })
    for await (const entry of this.relay.pull(previous, history)) {
      if (entry.head.seq === previous.seq + 1 && entry.head.hash === receipt) acknowledged = true
      for (const { id, file } of entry.changes) set(state.remote, id, file)
      state.head = entry.head
    }
    uniquePaths(state.remote)
    if (state.pending) {
      if (acknowledged) await this.apply(state, notify)
      else {
        delete state.pending
        await this.journal.save(state)
      }
      force = true
    }

    notify?.({ phase: "Finding files" })
    const listing = await this.scanner.scan(
      this.disk,
      this.relay.keys,
      force,
      (done) => notify?.({ phase: "Found", done }),
      (done, total, path) => notify?.({ phase: "Scanning", done, total, path }),
    )
    notify?.({ phase: "Comparing files" })
    const triples = match(state.base, state.remote, listing, moves, state.links)
    const report: Report = {
      conflicts: [],
      updated: 0,
      waiting: false,
      deferred: 0,
      recovered: this.journal.recovered,
      resolved: false,
    }
    const plans: Plan[] = []
    let linksChanged = false
    for (const t of triples) {
      if (t.base && t.local && t.local.path !== t.base.path && state.links[t.id] !== t.local.path) {
        state.links[t.id] = t.local.path
        linksChanged = true
      }
    }
    const editing = this.disk.editing?.()
    let blockCount = 0
    if (decision)
      triples.sort(
        (a, b) => Number(b.id === decision.conflict.id) - Number(a.id === decision.conflict.id),
      )
    for (const [index, t] of triples.entries()) {
      if (editing && [t.local, t.base, t.remote].some((f) => f && editing.has(f.path))) {
        report.waiting = true
        continue
      }
      if (t.base && !t.local) {
        check((await this.disk.read(t.base.path)) === null, "Vault still indexing " + t.base.path)
        const now = this.now(),
          since = this.missing.get(t.id) ?? now
        this.missing.set(t.id, since)
        if (now - since < 3000) {
          report.waiting = true
          continue
        }
      } else this.missing.delete(t.id)
      if (same(t.local, t.base) && same(t.remote, t.base)) continue
      notify?.({
        phase: "Comparing",
        done: index,
        total: triples.length,
        path: (t.local ?? t.remote ?? t.base)?.path,
      })
      const cached = this.reviews.get(t.id)
      const result =
        cached && stillMatches(t, cached) && decision?.conflict.id !== t.id
          ? cached
          : await plan(t, this.disk, this.relay, decision)
      if ("reason" in result) {
        this.reviews.set(t.id, result)
        report.conflicts.push(result)
        continue
      }
      blockCount += result.result?.blocks.length ?? 0
      if (plans.length && (plans.length >= 512 || blockCount > 12000)) {
        report.waiting = true
        // The rest of the vault may include unchanged files from previous batches.
        for (let i = index; i < triples.length; i++) {
          const { base, local, remote } = triples[i]
          if (!same(local, base) || !same(remote, base)) report.deferred++
        }
        break
      }
      if (decision && stillMatches(t, decision.conflict)) report.resolved = true
      plans.push(result)
    }

    // Never overwrite another identity, even if it is also scheduled to move.
    // Reserve occupied names, retaining both files under a stable suffix.
    const owners = new Map<string, Set<string>>()
    function reserve(path: string, id: string) {
      const name = canonical(path)
      if (!owners.has(name)) owners.set(name, new Set())
      owners.get(name)!.add(id)
    }
    for (const t of triples) for (const file of [t.local, t.remote]) if (file) reserve(file.path, t.id)
    const changes: Change[] = [],
      operations: Operation[] = []
    const prepared = new Map<string, Bytes>()
    const next = { ...state.remote }
    const uploads: Plan[] = []
    for (const p of plans) {
      const { id, local, remote } = p
      let file = p.result
      if (file) {
        const busy = (path: string) =>
          Array.from(owners.get(canonical(path)) ?? []).some((owner) => owner !== id)
        if (busy(file.path)) {
          const path = file.path
          let i = 0,
            name
          do {
            const suffix = " (" + id.slice(0, 8) + (i ? "-" + i : "") + ")"
            name = path.replace(/(\.[^./]+)?$/, suffix + "$1")
            i++
          } while (busy(name))
          p.result = file = { ...file, path: name }
        }
        reserve(file.path, id)
      }
      if (!same(file, remote)) {
        changes.push({ id, file })
        set(next, id, file)
        if (file && content(file) !== content(remote) && content(file) !== content(p.base))
          uploads.push(p)
      }
      if (p.data) prepared.set(id, p.data)
      operations.push({
        id,
        before: local,
        after: file,
        backup: ".obsync-recovery/" + randomId() + "/" + (local ?? file)?.path,
      })
    }
    uniquePaths(next)
    if (!operations.length) {
      if (linksChanged || this.journal.recovered || previous.seq !== state.head.seq)
        await this.journal.save(state)
      this.journal.recovered = false
      return report
    }
    notify?.({ phase: "Checking for missing blocks" })
    const missing = await this.relay.missing(uploads.flatMap((p) => p.result!.blocks))
    const total = missing.size
    for (const { result, local, data } of uploads) {
      const uploaded = () =>
        notify?.({
          phase: "Uploading",
          done: total - missing.size,
          total,
          unit: "blocks",
          path: result!.path,
        })
      if (missing.size) uploaded()
      await this.relay.upload(
        result!,
        missing,
        async () => {
          if (data) return data
          check(local)
          const actual = await inspect(this.disk, this.relay.keys, local.path)
          check(actual && same(actual.file, local), "File changed before upload")
          return actual.bytes
        },
        uploaded,
      )
    }
    check(!missing.size)
    notify?.({ phase: "Saving sync state" })
    const commit = changes.length ? await this.relay.prepare(state.head, changes) : undefined
    state.pending = { receipt: commit?.hash, operations }
    await this.journal.save(state)
    if (commit) {
      notify?.({ phase: "Publishing changes" })
      await commit.publish()
      state.head = { seq: state.head.seq + 1, hash: commit.hash }
      state.remote = next
    }
    report.waiting = (await this.apply(state, notify, prepared)) || report.waiting
    this.journal.recovered = false
    report.updated = operations.length
    return report
  }

  async history() {
    const versions: { file: FileRef; time: number; seq: number; config?: boolean }[] = []
    for await (const { changes, configChanges, time, head } of this.relay.pull(genesis())) {
      for (const change of configChanges ?? []) {
        validateConfig(change)
        if (change.file) versions.push({ file: change.file, time, seq: head.seq, config: true })
      }
      for (const { file } of changes) if (file) versions.push({ file, time, seq: head.seq })
    }
    return versions.reverse()
  }
}

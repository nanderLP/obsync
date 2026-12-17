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
import { Remote, Retry } from "./remote"
import { Journal, type State, type Operation } from "./state"

export interface Report {
  conflicts: Conflict[]
  updated: number
  waiting: boolean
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
  get sequence() {
    return this.state?.head.seq ?? -1
  }
  invalidate(path: string) {
    this.scanner.invalidate(path)
  }

  async sync(moves: Rename[] = [], decision?: Decision, force = false): Promise<Report> {
    check(!this.busy, "Sync already running")
    this.busy = true
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.run(moves, decision, force)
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

  private async apply(state: State, prepared = new Map<string, Bytes>()) {
    let changed = false
    for (const op of state.pending!.operations) {
      const applied = await applyOperation(this.disk, this.relay, op, prepared.get(op.id)).catch(
        (error) => {
          if (error instanceof Unsaved) return false
          throw error
        },
      )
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
    await this.journal.save(state)
    return changed
  }

  private async run(moves: Rename[], decision: Decision | undefined, force: boolean) {
    const state = (this.state ??= await this.journal.load())
    if (state.pending)
      for (const op of state.pending.operations) await finishSwap(this.disk, this.relay.keys, op)
    const previous = state.head
    const receipt = state.pending?.receipt
    let acknowledged = !receipt
    for await (const entry of this.relay.pull(previous)) {
      if (entry.head.seq === previous.seq + 1 && entry.head.hash === receipt) acknowledged = true
      for (const { id, file } of entry.changes) set(state.remote, id, file)
      state.head = entry.head
    }
    uniquePaths(state.remote)
    if (state.pending) {
      if (acknowledged) await this.apply(state)
      else {
        delete state.pending
        await this.journal.save(state)
      }
      force = true
    }

    const listing = await this.scanner.scan(this.disk, this.relay.keys, force)
    const triples = match(state.base, state.remote, listing, moves, state.links)
    const report: Report = {
      conflicts: [],
      updated: 0,
      waiting: false,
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
    for (const t of triples) {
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
    const missing = await this.relay.missing(uploads.flatMap((p) => p.result!.blocks))
    for (const { result, local, data } of uploads) {
      await this.relay.upload(result!, missing, async () => {
        if (data) return data
        check(local)
        const actual = await inspect(this.disk, this.relay.keys, local.path)
        check(actual && same(actual.file, local), "File changed before upload")
        return actual.bytes
      })
    }
    check(!missing.size)
    const commit = changes.length ? await this.relay.prepare(state.head, changes) : undefined
    state.pending = { receipt: commit?.hash, operations }
    await this.journal.save(state)
    if (commit) {
      await commit.publish()
      state.head = { seq: state.head.seq + 1, hash: commit.hash }
      state.remote = next
    }
    report.waiting = (await this.apply(state, prepared)) || report.waiting
    this.journal.recovered = false
    report.updated = operations.length
    return report
  }

  async history() {
    const versions: { file: FileRef; time: number; seq: number }[] = []
    for await (const { changes, time, head } of this.relay.pull(genesis()))
      for (const { file } of changes) if (file) versions.push({ file, time, seq: head.seq })
    return versions.reverse()
  }
}

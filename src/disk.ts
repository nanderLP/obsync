import { nextAudit } from "./audit"
import { type Bytes, type Keys, randomId } from "./crypto"
import { type FileRef, canonical, check, content, describe, same, validPath } from "./model"
import type { Operation } from "./state"
import type { Remote } from "./remote"

export type Listing = { path: string; stamp: string }
export class Unsaved extends Error {}
export interface Disk {
  children?(path: string): Promise<{ files: string[]; folders: string[] }>
  stamp?(path: string): Promise<string | null>
  editing?(): ReadonlySet<string>
  list(dirty?: ReadonlySet<string>, found?: (count: number) => void): Promise<Listing[]>
  read(path: string): Promise<Bytes | null>
  // All destinations must be absent. Paths include private recovery paths.
  move(from: string, to: string): Promise<void>
  write(path: string, data: Bytes): Promise<void>
  replace?(path: string, before: Bytes, after: Bytes): Promise<void>
  processText?(path: string, oldData: Bytes, newData: Bytes): Promise<boolean>
}
export async function inspect(disk: Disk, keys: Keys, path: string) {
  const bytes = await disk.read(path)
  return bytes === null ? null : { file: await describe(keys, path, bytes), bytes }
}

type Cached = { stamp: string; file: FileRef; audit: number }
export class Scanner {
  constructor(private now = Date.now) {}
  private cache = new Map<string, Cached>()
  private fresh = true
  private dirty = new Set<string>()
  invalidate(path: string) {
    this.dirty.add(path)
  }
  async scan(
    disk: Disk,
    keys: Keys,
    force = false,
    found?: (count: number) => void,
    scanning?: (done: number, total: number, path: string) => void,
  ) {
    const files = new Map<string, FileRef>()
    const next = new Map<string, Cached>()
    const full = force || this.fresh
    const now = this.now()
    const dirty = this.dirty
    this.dirty = new Set()
    try {
      const listing = await disk.list(full ? undefined : dirty, found)
      for (const { path, stamp } of listing) {
        scanning?.(files.size, listing.length, path)
        check(validPath(path), "Unsupported vault path: " + path)
        const key = canonical(path)
        check(!files.has(key), "Case or Unicode collision: " + path)
        const cached = this.cache.get(path)
        let file = cached?.file
        const refresh =
          !cached || full || dirty.has(path) || stamp !== cached.stamp || now >= cached.audit
        if (refresh) file = (await inspect(disk, keys, path))?.file
        check(file, "File changed while scanning: " + path)
        files.set(key, file)
        next.set(path, refresh ? { file, stamp, audit: nextAudit(path, now) } : cached)
      }
      this.fresh = false
      this.cache = next
      return files
    } catch (error) {
      this.fresh = true
      this.cache.clear()
      throw error
    }
  }
}

export async function verifiedWrite(
  disk: Disk,
  keys: Keys,
  path: string,
  data: Bytes,
  expected: FileRef,
) {
  await disk.write(path, data)
  const saved = await inspect(disk, keys, path)
  check(saved && content(saved.file) === content(expected), "Failed to verify staged file")
}

// A crash can land between the two adapter renames. The stage is fully
// verified *before* moving the old file. This repair needs no network.
export async function finishSwap(disk: Disk, keys: Keys, { before, after, backup }: Operation) {
  if (!before || !after || same(before, after)) return
  const get = (path: string) => inspect(disk, keys, path)
  const stage = backup + ".stage"
  if (!(await disk.read(backup)) || (await disk.read(before.path)) || (await disk.read(after.path)))
    return
  const staged = await get(stage)
  if (staged && content(staged.file) === content(after)) {
    await disk.move(stage, after.path)
  } else {
    const original = await get(backup)
    if (original && content(original.file) === content(before)) await disk.move(backup, before.path)
  }
}

// A concurrent edit leaves the previous baseline intact. The next sync
// reconciles that edit against the new remote version.
export async function applyOperation(
  disk: Disk,
  remote: Remote,
  op: Operation,
  prepared?: Bytes,
  downloading?: (done: number, total: number) => void,
) {
  const { before, after, backup } = op
  if (same(before, after)) return true
  const editing = disk.editing?.()
  if ((before && editing?.has(before.path)) || (after && editing?.has(after.path))) return false
  const get = (path: string) => inspect(disk, remote.keys, path)
  const old = before ? await get(before.path) : null
  const moved = before && after && before.path !== after.path
  const target = after ? (after.path === before?.path ? old : await get(after.path)) : null
  if (!after && !old) return true
  if (after && same(target?.file ?? null, after) && (!moved || !old)) return true
  if (!same(old?.file ?? null, before) || (target && (!before || moved))) return false

  const stage = backup + ".stage"
  let saved = before ? await get(backup) : null
  if (saved && content(saved.file) !== content(before)) {
    await disk.move(backup, backup + ".partial-" + randomId())
    saved = null
  }
  if (after) {
    const staged = await get(stage)
    if (!staged || content(staged.file) !== content(after)) {
      const bytes = prepared ?? (await remote.download(after, old ?? undefined, downloading))
      if (before && old && !moved && disk.processText && /\.(md|txt)$/i.test(before.path)) {
        if (!saved) {
          await verifiedWrite(disk, remote.keys, backup, old.bytes, before)
          saved = old
        }
        if (await disk.processText(before.path, old.bytes, bytes)) return true
      }
      if (staged) await disk.move(stage, stage + ".partial-" + randomId())
      await verifiedWrite(disk, remote.keys, stage, bytes, after)
    }
  }
  if (before) {
    if (!same((await get(before.path))?.file ?? null, before)) return false
    const dest = saved ? backup + ".retry-" + randomId() : backup
    await disk.move(before.path, dest)
    const actual = await get(dest)
    if (!actual || content(actual.file) !== content(before)) {
      if (actual) await disk.move(dest, before.path)
      throw Error("File changed during replacement. Check " + dest)
    }
  }
  if (after) {
    await disk.move(stage, after.path)
    check(same((await get(after.path))?.file ?? null, after), "Replacement verification failed")
  }
  return true
}

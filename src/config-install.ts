import { randomId, type Bytes, type Keys } from "./crypto"
import { inspect, verifiedWrite, type Disk } from "./disk"
import { check, describe, same, type Version } from "./model"
import type { Operation } from "./state"
import { members } from "./config-files"

export type Step = Operation & { target: string }

export async function stage(
  disk: Disk,
  keys: Keys,
  root: string,
  path: string,
  before: (Bytes | null)[],
  after: (Bytes | null)[],
) {
  const ops: Step[] = []
  const id = randomId()
  for (const [i, name] of members(path).entries()) {
    const target = root + "/" + name
    const ref = (bytes: Bytes | null) => (bytes ? describe(keys, target, bytes) : null)
    const from = await ref(before[i]),
      to = await ref(after[i])
    const backup = ".obsync-recovery/" + id + "/" + target
    if (to && !same(from, to)) await verifiedWrite(disk, keys, backup + ".stage", after[i]!, to)
    ops.push({ id, before: from, after: to, backup, target })
  }
  const manifest = ops[0]
  if (
    ops.length > 1 &&
    manifest.after &&
    same(manifest.before, manifest.after) &&
    ops.some((op) => !same(op.before, op.after))
  ) {
    await verifiedWrite(disk, keys, manifest.backup + ".stage", after[0]!, manifest.after)
  }
  return ops
}

// All stages are durable before the plan is checkpointed. Remove the old
// manifest first and expose the new one last. Never replace data.json as
// part of an install. Every intermediate state can be resumed after a crash.
export async function install(disk: Disk, keys: Keys, ops: Step[]) {
  const read = async (path: string) => (await inspect(disk, keys, path))?.file ?? null
  const matches = async (path: string, expected: Version) =>
    same(await read(path), expected && { ...expected, path })
  const changes = ops.filter((op) => !same(op.before, op.after))
  // A development build can change JS or CSS without changing the manifest.
  const barrier = ops.length > 1 && same(ops[0].before, ops[0].after) && changes.length ? ops[0] : null
  if (barrier) changes.unshift(barrier)
  const rollback = async () => {
    for (const op of [...changes].reverse()) {
      const { backup, before, after } = op,
        path = op.target
      if (before && !(await matches(backup, before))) continue
      if (after && (await matches(path, after)) && !(await disk.read(backup + ".stage"))) {
        await disk.move(path, backup + ".stage")
      }
      if (before && !(await disk.read(path))) await disk.move(backup, path)
    }
    return false
  }
  for (const op of ops) {
    const { before, after, backup } = op,
      path = op.target
    const actual = await read(path)
    if (same(actual, after)) continue
    if (!same(actual, before) && !(actual === null && before && (await matches(backup, before))))
      return rollback()
    if (after && !(await matches(backup + ".stage", after))) return rollback()
  }
  if (
    barrier &&
    !(await matches(barrier.backup, barrier.before)) &&
    !(await matches(barrier.backup + ".stage", barrier.after))
  )
    return rollback()
  for (const op of changes) {
    const { before, after, backup } = op,
      path = op.target
    if (!before || (op !== barrier && (await matches(path, after))) || (await matches(backup, before)))
      continue
    if (!(await matches(path, before))) return rollback()
    await disk.move(path, backup)
    if (!(await matches(backup, before))) {
      if (!(await disk.read(path))) await disk.move(backup, path)
      return rollback()
    }
  }
  for (const op of [...changes].reverse()) {
    const { after, backup } = op,
      path = op.target
    if (await matches(path, after)) continue
    if (!after || (await disk.read(path))) return rollback()
    await disk.move(backup + ".stage", path)
    check(await matches(path, after), "Could not verify " + path)
  }
  return true
}

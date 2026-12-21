import { decode, digest, type Bytes, type Keys } from "./crypto"
import { check, describe, same } from "./model"
import { verifiedWrite, type Disk } from "./disk"
import type { Step } from "./config-install"
import { members, selfPackage } from "./config-files"

// A build marker catches mixed or partial manual installs. Trust comes from
// the authenticated vault and the device's plugin approval policy.
export async function completeRelease(files: (Bytes | null)[]) {
  const [manifest, code, css] = files
  if (!manifest || !code?.length || !css) return false
  const info = JSON.parse(decode(manifest))
  return (
    info.id === "obsync" &&
    /^\d+\.\d+\.\d+$/.test(info.version) &&
    info.obsyncBuild === (await digest(JSON.stringify([info.version, decode(code), decode(css)])))
  )
}

// Keep the live entry point and manifest in place throughout installation.
// Check all staged bytes and originals before changing anything. An interrupted
// install resumes from the local journal, with the manifest committed last.
export async function installUpdate(disk: Disk, keys: Keys, root: string, ops: Step[]) {
  check(disk.replace, "This adapter cannot stage an Obsync update")
  const targets = members(selfPackage).map((name) => root + "/" + name)
  check(ops.length === targets.length)
  const files: Bytes[] = []
  const changes: { op: Step; before: Bytes; after: Bytes }[] = []
  for (const [i, op] of ops.entries()) {
    check(op.target === targets[i] && op.before && op.after)
    const current = await disk.read(op.target)
    check(current, "Obsync installation is incomplete")
    const actual = await describe(keys, op.target, current)
    if (same(actual, op.after)) {
      files.push(current)
      continue
    }
    if (!same(actual, op.before)) return false
    const staged = await disk.read(op.backup + ".stage")
    if (!staged || !same(await describe(keys, op.target, staged), op.after)) return false
    files.push(staged)
    changes.push({ op, before: current, after: staged })
  }
  check(await completeRelease(files), "Incomplete Obsync update")
  for (const { op, before } of changes) {
    const saved = await disk.read(op.backup)
    if (!saved) await verifiedWrite(disk, keys, op.backup, before, op.before!)
    else check(same(await describe(keys, op.target, saved), op.before), "Invalid update backup")
  }
  for (const { op, before, after } of changes.reverse()) {
    await disk.replace(op.target, before, after)
    const installed = await disk.read(op.target)
    check(
      installed && same(await describe(keys, op.target, installed), op.after),
      "Obsync update verification failed",
    )
  }
  return true
}

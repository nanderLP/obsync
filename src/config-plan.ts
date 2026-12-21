import { decode, utf, type Bytes } from "./crypto"
import { describe, same, check } from "./model"
import type { Remote } from "./remote"
import type { Conflict, Decision } from "./plan"
import { merge } from "./merge"
import { mergeJson, mergeMembers, serialize } from "./json-merge"
import {
  selfPackage,
  bundle,
  category,
  newer,
  normalize,
  hasLocalFields,
  sharedSettings,
  type ConfigFile,
} from "./config-files"

type Ref = ConfigFile | null
export const equivalent = (a: Ref, b: Ref) => same(a, b) && a?.version === b?.version
export type Selection = { file: Ref; data?: Bytes }
export type Input = {
  path: string
  base: Ref
  local: Ref
  remote: Ref
  bytes?: Bytes
  approveCode: boolean
}
export function matches(input: Input, d?: Decision) {
  const c = d?.conflict
  return (
    !!c?.config &&
    c.path === input.path &&
    equivalent(input.base, c.base) &&
    equivalent(input.local, c.local) &&
    equivalent(input.remote, c.remote)
  )
}
export async function choose(
  input: Input,
  relay: Remote,
  decision?: Decision,
): Promise<Selection | Conflict> {
  const { path, base, local, remote, bytes, approveCode } = input
  const conflict = (reason: string): Conflict => ({
    config: true,
    id: path,
    path,
    base,
    local,
    remote,
    reason,
  })
  const here = { file: local, data: bytes },
    there = { file: remote }
  const picked = matches(input, decision) ? decision : undefined
  if (path === selfPackage) {
    check(local)
    if (!remote || equivalent(local, remote)) return here
    const diff = newer(local.version!, remote.version!)
    if (diff > 0) return here
    if (!diff)
      return conflict("Different Obsync builds at the same version. Install a newer release manually.")
    if (approveCode && picked?.choice !== "remote")
      return { ...conflict("Approve Obsync update for next restart"), approval: true }
    return there
  }
  if (picked?.choice === "local") return here
  if (picked?.choice === "remote") return there
  const custom = async (data: Bytes) => ({
    file: { ...(await describe(relay.keys, path, data)), version: local?.version },
    data,
  })
  if (equivalent(local, remote) || equivalent(base, remote)) return here
  if (bundle(path)) {
    if (!remote && local) return conflict("Removed on another device. Remove this package here?")
    if (!local && base) return conflict("Package removed here and updated on another device")
    if (local && remote && !equivalent(local, base)) {
      const diff = newer(local.version!, remote.version!)
      if (!diff) return conflict("Different builds of the same or incomparable versions")
      if (diff > 0) return here
    }
    if (approveCode && category(path) === "plugins")
      return { ...conflict("Approve incoming plugin code"), approval: true }
    return there
  }
  if (equivalent(local, base)) return there
  if (!local || !remote) return conflict("Deletion and edit")
  check(bytes)
  const read = async (f: ConfigFile) => decode(await relay.download(f))
  const l = decode(bytes),
    r = await read(remote),
    b = base && (await read(base))
  if (category(path) === "snippets") {
    if (picked?.choice === "custom" && picked.text !== undefined) return custom(utf(picked.text))
    if (Math.max(local.size, remote.size, base?.size ?? 0) > 2 * 1024 * 1024)
      return conflict("Different stylesheets")
    const parts = b === null ? [{ base: "", local: l, remote: r }] : merge(b, l, r)
    if (parts.every((p) => typeof p === "string")) return custom(utf(parts.join("")))
    return { ...conflict("Overlapping CSS edits"), parts }
  }
  // Older history can contain device-local fields. Remove them before
  // comparing three-way inputs, including conflict choices.
  const parse = (text: string) => {
    if (!hasLocalFields(path)) return JSON.parse(text)
    const shared = sharedSettings(path, utf(text))
    return shared ? JSON.parse(decode(shared)) : {}
  }
  const original = b === null ? undefined : parse(b)
  const left = JSON.parse(l),
    right = parse(r)
  if (
    (path === "community-plugins.json" || path === "core-plugins.json") &&
    Array.isArray(left) &&
    Array.isArray(right) &&
    (!base || Array.isArray(original))
  ) {
    return custom(normalize(path, utf(JSON.stringify(mergeMembers(original ?? [], left, right)))))
  }
  const { value, issues } = mergeJson(original, left, right, picked?.picks)
  if (issues.length) return { ...conflict("Conflicting settings"), issues }
  return custom(utf(serialize(value)))
}

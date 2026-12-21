import { decode, utf, randomId, type Bytes } from "./crypto"
import {
  type Version,
  type FileRef,
  type Tree,
  canonical,
  check,
  content,
  same,
  describe,
  validPath,
} from "./model"
import { merge, type Part } from "./merge"
import { inspect, type Disk } from "./disk"
import type { Difference, Picks } from "./json-merge"
import type { Remote } from "./remote"

export type Triple = { id: string; base: Version; local: Version; remote: Version }
export type Conflict = Triple & {
  config?: boolean
  approval?: boolean
  issues?: Difference[]
  parts?: Part[]
  path?: string
  reason: string
}
export type Decision = {
  conflict: Conflict
  picks?: Picks
  choice: "local" | "remote" | "custom"
  path?: string
  text?: string
}
export type Plan = Triple & { result: Version; data?: Bytes }
export type Rename = { from: string; to: string }

export function match(
  base: Tree,
  remote: Tree,
  listing: Map<string, FileRef>,
  moves: Rename[],
  links: Record<string, string>,
) {
  const remaining = new Map(listing)
  function take(path: string) {
    const key = canonical(path),
      file = remaining.get(key)
    remaining.delete(key)
    return file ?? null
  }
  const triples: Triple[] = []
  for (const [id, file] of Object.entries(base)) {
    let path = links[id] ?? file.path
    for (const { from, to } of moves)
      if (path === from || path.startsWith(from + "/")) path = to + path.slice(from.length)
    const local = take(path) ?? take(file.path)
    triples.push({ id, base: file, local, remote: remote[id] ?? null })
  }
  // Recover offline moves only for a unique exact byte match in both directions.
  const unpaired = triples.filter((t) => !t.local)
  const missing = new Map<string, Triple | null>()
  const added = new Map<string, FileRef | null>()
  for (const t of unpaired) {
    const key = content(t.base)
    missing.set(key, missing.has(key) ? null : t)
  }
  for (const file of remaining.values()) {
    const key = content(file)
    added.set(key, added.has(key) ? null : file)
  }
  for (const [key, t] of missing) {
    const file = added.get(key)
    if (t && file) t.local = take(file.path)
  }
  for (const [id, file] of Object.entries(remote))
    if (!base[id]) triples.push({ id, base: null, local: take(file.path), remote: file })
  for (const file of remaining.values())
    triples.push({ id: randomId(), base: null, local: file, remote: null })
  return triples
}

export function stillMatches(t: Triple, c: Conflict) {
  return t.id === c.id && same(t.base, c.base) && same(t.local, c.local) && same(t.remote, c.remote)
}

export async function plan(
  t: Triple,
  disk: Disk,
  relay: Remote,
  decision?: Decision,
): Promise<Plan | Conflict> {
  const { base, local, remote } = t
  const finish = (result: Version, data?: Bytes): Plan => ({ ...t, result, data })
  const custom = async (path: string, data: Bytes) =>
    finish(await describe(relay.keys, path, data), data)
  if (decision && stillMatches(t, decision.conflict)) {
    const { choice, path, text } = decision
    if (choice === "custom") {
      check(path && validPath(path) && text !== undefined, "Choose a valid relative path")
      return custom(path, utf(text))
    }
    const file = choice === "local" ? local : remote
    if (path && file) {
      check(validPath(path))
      return finish({ ...file, path })
    }
    return finish(file)
  }
  if (same(local, remote) || same(remote, base)) return finish(local)
  if (same(local, base)) return finish(remote)
  if (!local || !remote) return { ...t, reason: "Deletion and edit" }
  const path =
    local.path === remote.path || base?.path === remote.path
      ? local.path
      : base?.path === local.path
        ? remote.path
        : undefined
  const selected =
    content(local) === content(remote) || content(base) === content(remote)
      ? local
      : content(base) === content(local)
        ? remote
        : undefined
  if (selected && path) return finish({ ...selected, path })
  const reason = !path
    ? "Different destinations"
    : !base
      ? "Created on both devices"
      : "Overlapping edits"
  if (
    !/\.(md|txt|markdown)$/i.test(local.path) ||
    !/\.(md|txt|markdown)$/i.test(remote.path) ||
    Math.max(local.size, remote.size, base?.size ?? 0) > 2 * 1024 * 1024
  )
    return { ...t, reason: path ? "Two file versions" : reason, path }
  const current = await inspect(disk, relay.keys, local.path)
  check(current && same(current.file, local), "File changed while merging")
  const original = base ? await relay.download(base, current) : new Uint8Array()
  const other = await relay.download(remote, current)
  let parts: Part[]
  try {
    const a = decode(original),
      b = decode(current.bytes),
      c = decode(other)
    if ([a, b, c].some((s) => s.includes("\0"))) throw Error()
    parts = base ? merge(a, b, c) : [{ base: a, local: b, remote: c }]
  } catch {
    return { ...t, path, reason: "Two file versions" }
  }
  if (path && parts.every((p) => typeof p === "string")) return custom(path, utf(parts.join("")))
  return { ...t, path, reason, parts }
}

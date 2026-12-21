// undefined represents an absent property, distinct from an explicit null.
export type Value = null | boolean | number | string | Value[] | { [key: string]: Value }
type Optional = Value | undefined
export type Difference = { path: string; base: Optional; local: Optional; remote: Optional }
export type Picks = Record<string, "local" | "remote">
const object = (v: Optional): v is Record<string, Value> =>
  v !== null && typeof v === "object" && !Array.isArray(v)

export function ordered(v: Value, depth = 0): Value {
  if (depth > 100) throw Error("Settings are nested too deeply")
  if (
    typeof v === "number" &&
    (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v)))
  )
    throw Error("Cannot safely represent this number")
  if (Array.isArray(v)) return v.map((item) => ordered(item, depth + 1))
  if (!object(v)) return v
  return Object.fromEntries(
    Object.keys(v)
      .sort()
      .map((k) => [k, ordered(v[k], depth + 1)]),
  )
}
export const serialize = (v: Value) => JSON.stringify(ordered(v), null, 2)
const equal = (a: Optional, b: Optional) => a === b || JSON.stringify(a) === JSON.stringify(b)
const get = (o: Optional, k: string) =>
  object(o) && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined

// Inputs are normalized before comparison. Arrays are opaque except for
// explicit membership lists. A new device adopts shared defaults on collision.
export function mergeJson(base: Optional, local: Value, remote: Value, picks?: Picks) {
  const issues: Difference[] = []
  function visit(b: Optional, l: Optional, r: Optional, path: string): Optional {
    if (equal(l, r) || equal(b, r)) return l
    if (equal(b, l)) return r
    if ((object(b) || b === undefined) && object(l) && object(r)) {
      const pairs: [string, Value][] = []
      for (const k of new Set([...Object.keys(l), ...Object.keys(r)])) {
        const child = path + "/" + k.replace(/~/g, "~0").replace(/\//g, "~1")
        const result = visit(get(b, k), get(l, k), get(r, k), child)
        if (result !== undefined) pairs.push([k, result])
      }
      return Object.fromEntries(pairs)
    }
    if (base === undefined) return r
    const choice = picks?.[path]
    if (!choice) issues.push({ path, base: b, local: l, remote: r })
    return choice === "remote" ? r : l
  }
  return { value: visit(base, local, remote, "")!, issues }
}

export function mergeMembers(base: string[], local: string[], remote: string[]) {
  const b = new Set(base),
    l = new Set(local),
    r = new Set(remote)
  return [...new Set([...local, ...remote])]
    .filter((id) => !b.has(id) || (l.has(id) && r.has(id)))
    .sort()
}

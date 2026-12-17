import { diffArrays } from "diff"

export type Hunk = { base: string; local: string; remote: string }
export type Part = string | Hunk
type Edit = { start: number; end: number; side: "local" | "remote"; text: string }

function edits(base: string[], next: string[], side: Edit["side"]) {
  const diff = diffArrays(base, next, { maxEditLength: 2048, timeout: 150 })
  if (!diff) return null
  let cursor = 0,
    last: Edit | undefined
  const result: Edit[] = []
  for (const span of diff) {
    if (!span.added && !span.removed) {
      cursor += span.count
      last = undefined
      continue
    }
    if (!last) {
      last = { start: cursor, end: cursor, side, text: "" }
      result.push(last)
    }
    if (span.added) last.text += span.value.join("")
    else last.end = cursor += span.count
  }
  return result
}

const lines = (s: string) => s.match(/[^\n]*\n|[^\n]+$/g) ?? []
const words = (s: string) => s.match(/[\p{L}\p{M}\p{N}_]+|[^\S\n]+|\n|[^\s]/gu) ?? []

// Only intersecting half-open edit ranges compete. Two insertions at the
// same boundary compete too. Unchanged text is copied byte for byte.
export function merge(base: string, local: string, remote: string, fine = false): Part[] {
  if (local === remote || remote === base) return [local]
  if (local === base) return [remote]
  const split = fine ? words : lines
  const source = split(base)
  const left = edits(source, split(local), "local"),
    right = edits(source, split(remote), "remote")
  if (!left || !right) return [{ base, local, remote }]
  const sorted = [...left, ...right].sort((a, b) => a.start - b.start || a.end - b.end)
  const result: Part[] = []
  let cursor = 0
  function push(part: Part) {
    if (typeof part === "string" && typeof result[result.length - 1] === "string")
      result[result.length - 1] += part
    else if (part) result.push(part)
  }
  for (let i = 0; i < sorted.length;) {
    const start = sorted[i].start
    let end = sorted[i].end
    const group = [sorted[i++]]
    while (
      i < sorted.length &&
      (sorted[i].start < end || (end === start && sorted[i].start === start && sorted[i].end === start))
    ) {
      end = Math.max(end, sorted[i].end)
      group.push(sorted[i++])
    }
    push(source.slice(cursor, start).join(""))
    const original = source.slice(start, end).join("")
    function apply(side: Edit["side"]) {
      let at = start,
        text = ""
      for (const edit of group)
        if (edit.side === side) {
          text += source.slice(at, edit.start).join("") + edit.text
          at = edit.end
        }
      return text + source.slice(at, end).join("")
    }
    const a = apply("local"),
      b = apply("remote")
    if (a === b || b === original) push(a)
    else if (a === original) push(b)
    else if (!fine && original && a && b && Math.max(original.length, a.length, b.length) < 16000) {
      const refined = merge(original, a, b, true)
      // Keep whole lines for review when word boundaries are ambiguous.
      if (refined.every((p) => typeof p === "string")) push(refined.join(""))
      else push({ base: original, local: a, remote: b })
    } else push({ base: original, local: a, remote: b })
    cursor = end
  }
  push(source.slice(cursor).join(""))
  return result
}

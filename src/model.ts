import { type Bytes, type Keys } from "./crypto"

export const BLOCK = 1024 * 1024
export type FileRef = { path: string; size: number; blocks: string[] }
export type Version = FileRef | null
export type Tree = Record<string, FileRef>
export type Change = { id: string; file: Version }
export type Head = { seq: number; hash: string }
export const genesis = (): Head => ({ seq: 0, hash: "0".repeat(64) })
export function check(ok: unknown, message = "Invalid sync data"): asserts ok {
  if (!ok) throw Error(message)
}
export function validPath(path: string) {
  return (
    typeof path === "string" &&
    path
      .split("/")
      .every(
        (p) =>
          p &&
          !p.startsWith(".") &&
          !/[\x00-\x1f\\:*?"<>|]/.test(p) &&
          !/[. ]$/.test(p) &&
          !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p),
      )
  )
}
export const canonical = (path: string) => path.normalize("NFC").toLowerCase()
export const content = (file: Version) => (file ? file.size + ":" + file.blocks.join(",") : "-")
export const same = (a: Version, b: Version) => a?.path === b?.path && content(a) === content(b)
export function set(tree: Tree, id: string, file: Version) {
  if (file) tree[id] = file
  else delete tree[id]
}
export function validate({ id, file }: Change) {
  check(typeof id === "string" && /^[a-f0-9]{32}$/.test(id))
  if (file === null) return
  check(
    validPath(file.path) &&
      Number.isSafeInteger(file.size) &&
      file.size >= 0 &&
      Array.isArray(file.blocks) &&
      file.blocks.length === Math.ceil(file.size / BLOCK) &&
      file.blocks.every((b) => typeof b === "string" && /^[a-f0-9]{64}$/.test(b)),
  )
}
export function uniquePaths(tree: Tree) {
  const paths = new Set<string>()
  for (const file of Object.values(tree)) {
    const path = canonical(file.path)
    check(!paths.has(path), "Duplicate path: " + path)
    paths.add(path)
  }
  for (const path of paths) {
    for (let n = path.indexOf("/"); n >= 0; n = path.indexOf("/", n + 1))
      check(!paths.has(path.slice(0, n)), "File blocks folder: " + path)
  }
}
export async function describe(keys: Keys, path: string, data: Bytes): Promise<FileRef> {
  const blocks: string[] = []
  for (let start = 0; start < data.length; start += BLOCK)
    blocks.push(await keys.id(data.subarray(start, start + BLOCK)))
  return { path, size: data.length, blocks }
}

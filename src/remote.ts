import { type Keys, type Bytes, digest, utf, decode } from "./crypto"
import { selfPackage, type ConfigFile, type ConfigChange } from "./config-files"
import { BLOCK, type Change, type FileRef, type Head, check, validate } from "./model"

export type Transport = (
  method: string,
  path: string,
  body?: Bytes,
) => Promise<{ status: number; data: Bytes }>
export type Entry = {
  head: Head
  changes: Change[]
  time: number
  configChanges?: ConfigChange[]
  update?: ConfigFile
}
export interface PartialStore {
  read(id: string): Promise<Bytes | null>
  write(id: string, data: Bytes): Promise<void>
  remove(id: string): Promise<void>
}
export class Retry extends Error {}
export class Remote {
  constructor(
    readonly keys: Keys,
    private send: Transport,
    private partials?: PartialStore,
  ) {}
  private async request(method: string, path: string, body?: Bytes) {
    const { status, data } = await this.send(method, "/v1/" + path, body)
    if (status === 409) throw new Retry("Concurrent upload. Retrying.")
    if (status === 412) throw Error("Relay history changed or rolled back. Check the server backup.")
    if (status === 401) throw Error("Relay rejected the access token.")
    check(status === 200, "Relay returned HTTP " + status)
    return data
  }
  private async post(path: string, body: unknown) {
    return JSON.parse(decode(await this.request("POST", path, utf(JSON.stringify(body)))))
  }
  async *pull(start: Head, progress?: (done: number, total: number) => void): AsyncGenerator<Entry> {
    let current = start
    for (;;) {
      const { rows, tip } = await this.post("pull", current)
      check(Array.isArray(rows) && Number.isSafeInteger(tip.seq) && tip.seq >= current.seq)
      if (rows.length) progress?.(current.seq - start.seq, tip.seq - start.seq)
      for (const row of rows) {
        check(
          row.seq === current.seq + 1 && row.hash === (await digest(row.body)),
          "Broken relay history",
        )
        const { changes, time, configChanges, update } = await this.keys.open(
          "log:" + row.seq + ":" + current.hash,
          row.body,
        )
        check(Array.isArray(changes) && Number.isSafeInteger(time))
        changes.forEach(validate)
        current = { seq: row.seq, hash: row.hash }
        progress?.(current.seq - start.seq, tip.seq - start.seq)
        yield { head: current, changes, time, configChanges, update }
      }
      if (current.seq === tip.seq) {
        check(current.hash === tip.hash, "Incorrect relay tip")
        return
      }
      check(rows.length && current.seq < tip.seq, "Incomplete relay history")
    }
  }
  async prepare(head: Head, changes: Change[], configChanges?: ConfigChange[]) {
    const body = await this.keys.seal("log:" + (head.seq + 1) + ":" + head.hash, {
      changes,
      time: Date.now(),
      // 0.3.x rejects Obsync in configChanges. Keep this optional extension separate.
      configChanges: configChanges?.filter((c) => c.path !== selfPackage),
      update: configChanges?.find((c) => c.path === selfPackage)?.file,
    })
    const hash = await digest(body)
    const ids = [...new Set([...changes, ...(configChanges ?? [])].flatMap((c) => c.file?.blocks ?? []))]
    check(body.length <= 4000000 && ids.length <= 50000, "Change batch too large")
    return {
      hash,
      publish: async () => {
        const reply = await this.post("commit", { prev: head.hash, body, ids })
        check(reply.hash === hash, "Incorrect commit receipt")
      },
    }
  }
  async missing(ids: string[]) {
    return new Set<string>(ids.length ? await this.post("missing", [...new Set(ids)]) : [])
  }
  async upload(file: FileRef, missing: Set<string>, read: () => Promise<Bytes>, uploaded?: () => void) {
    if (!file.blocks.some((id) => missing.has(id))) return
    const data = await read()
    for (const [i, id] of file.blocks.entries()) {
      if (!missing.delete(id)) continue
      const part = data.subarray(i * BLOCK, (i + 1) * BLOCK)
      check((await this.keys.id(part)) === id, "Local file changed during upload")
      await this.request("PUT", "chunk/" + id, await this.keys.encrypt("chunk:" + id, part))
      uploaded?.()
    }
  }
  // Ciphertext from interrupted multi-block downloads is disposable. Always
  // authenticate it before use, and refetch damaged cache entries.
  private async block(id: string, resume: boolean) {
    const label = "chunk:" + id
    const store = resume ? this.partials : undefined
    const cached = await store?.read(id)
    if (cached) {
      try {
        return await this.keys.decrypt(label, cached)
      } catch {
        await store!.remove(id)
      }
    }
    const body = await this.request("GET", "chunk/" + id)
    const bytes = await this.keys.decrypt(label, body)
    if (store) await store.write(id, body)
    return bytes
  }

  async download(
    file: FileRef,
    reuse?: { file: FileRef; bytes: Bytes },
    downloading?: (done: number, total: number) => void,
  ) {
    const pieces = new Map<string, Bytes>()
    reuse?.file.blocks.forEach((id, i) =>
      pieces.set(id, reuse.bytes.subarray(i * BLOCK, (i + 1) * BLOCK)),
    )
    const out = new Uint8Array(file.size)
    const fetched = new Set<string>()
    for (const [i, id] of file.blocks.entries()) {
      downloading?.(i, file.blocks.length)
      if (!pieces.has(id) && file.blocks.length > 1) fetched.add(id)
      const part = pieces.get(id) ?? (await this.block(id, file.blocks.length > 1))
      check(
        part.length === Math.min(BLOCK, file.size - i * BLOCK) && (await this.keys.id(part)) === id,
        "Damaged file block",
      )
      out.set(part, i * BLOCK)
      pieces.set(id, out.subarray(i * BLOCK, i * BLOCK + part.length))
    }
    for (const id of fetched) await this.partials?.remove(id)
    return out
  }
}

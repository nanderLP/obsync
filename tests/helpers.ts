import { type Bytes, Keys, utf, decode, randomId } from "../src/crypto"
import { type Disk } from "../src/disk"
import { Engine } from "../src/engine"
import { Remote, type Transport } from "../src/remote"
import { Journal } from "../src/state"
import { relay } from "../server/index.mjs"
import { once } from "node:events"
import type { TestContext } from "node:test"
import type { AddressInfo } from "node:net"

export class Memory implements Disk {
  files = new Map<string, Bytes>()
  partials = new Map<string, Bytes>()
  slots: (string | null)[] = [null, null]
  versions = new Map<string, number>()
  put(path: string, text: string | Bytes) {
    this.files.set(path, typeof text === "string" ? utf(text) : text)
    this.versions.set(path, (this.versions.get(path) ?? 0) + 1)
  }
  text(path: string) {
    return this.files.has(path) ? decode(this.files.get(path)!) : null
  }
  async list() {
    return [...this.files.keys()]
      .filter((p) => !p.startsWith("."))
      .map((path) => ({ path, stamp: String(this.versions.get(path)) }))
  }
  async read(path: string) {
    return this.files.get(path) ?? null
  }
  async move(from: string, to: string) {
    if (!this.files.has(from) || this.files.has(to)) throw Error("Move failed " + from + " => " + to)
    this.put(to, this.files.get(from)!)
    this.files.delete(from)
  }
  async write(path: string, data: Bytes) {
    if (this.files.has(path)) throw Error("Exists " + path)
    this.put(path, data)
  }
}

export async function setup(t: TestContext, filename = ":memory:") {
  const token = randomId(),
    secret = randomId() + randomId()
  const server = relay(filename, token)
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port
  const send: Transport = async (method, path, body) => {
    const res = await fetch(url + path, { method, headers: { Authorization: "Bearer " + token }, body })
    return { status: res.status, data: new Uint8Array(await res.arrayBuffer()) }
  }
  const keys = await Keys.from(secret)
  function device(disk = new Memory(), transport = send, key = keys) {
    const journal = new Journal(key, {
      async read(i) {
        return disk.slots[i]
      },
      async write(i, s) {
        disk.slots[i] = s
      },
    })
    let time = 0
    const engine = new Engine(
      disk,
      new Remote(key, transport, {
        async read(id) {
          return disk.partials.get(id) ?? null
        },
        async write(id, data) {
          disk.partials.set(id, data)
        },
        async remove(id) {
          disk.partials.delete(id)
        },
      }),
      journal,
      () => (time += 5000),
    )
    return { disk, engine, sync: engine.sync.bind(engine) }
  }
  return { device, a: device(), b: device(), url, send, keys, token, server }
}

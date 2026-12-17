import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { setTimeout as sleep } from "node:timers/promises"
import { setup } from "./helpers"
import { LiveUpdates } from "../src/live"
import { utf } from "../src/crypto"

test(
  "event socket denies invalid credentials without disclosing the revision",
  { timeout: 3000 },
  async (t) => {
    const { url } = await setup(t)
    const socket = new WebSocket(url.replace("http", "ws") + "/v1/events")
    const messages: string[] = []
    socket.onmessage = (e) => messages.push(e.data)
    await once(socket, "open")
    socket.send("Bearer wrong")
    const [closed] = await once(socket, "close")
    assert.equal(closed.code, 1008)
    assert.deepEqual(messages, [])
  },
)

test(
  "only committed changes notify, and reconnect catches missed commits",
  { timeout: 5000 },
  async (t) => {
    const { url, token, send, a } = await setup(t)
    const hints: number[] = []
    const live = new LiveUpdates(url, token, (seq) => hints.push(seq))
    t.after(() => live.stop())
    live.wake()
    while (!live.connected) await sleep(5, undefined, { signal: t.signal })
    assert.deepEqual(hints, [0])
    const payload = utf(JSON.stringify({ prev: "f".repeat(64), body: "a".repeat(64), ids: [] }))
    assert.equal((await send("POST", "/v1/commit", payload)).status, 409)
    a.disk.put("note.md", "one")
    await a.sync()
    while (hints.length < 2) await sleep(5, undefined, { signal: t.signal })
    assert.deepEqual(hints, [0, 1])
    live["socket"]!.close()
    while (live.connected) await sleep(5, undefined, { signal: t.signal })
    a.disk.put("note.md", "two")
    await a.sync()
    while (!live.connected) await sleep(5, undefined, { signal: t.signal })
    assert.deepEqual(hints, [0, 1, 2])
    live.stop()
    live.wake()
    assert.equal(live.connected, false)
    assert.equal(live["socket"], undefined)
  },
)

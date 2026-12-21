import test from "node:test"
import assert from "node:assert/strict"
import { setup, Memory } from "./helpers"
import { Keys, utf, decode, randomId } from "../src/crypto"
import { merge } from "../src/merge"
import { BLOCK, validPath } from "../src/model"
import type { Progress } from "../src/engine"

test("progress counts distinct uploads and tracks a large download without changing sync", async (t) => {
  const { a, b } = await setup(t)
  const events: Progress[] = []
  const record = (event: Progress) => events.push(event)
  const data = new Uint8Array(BLOCK * 2 + 1)
  a.disk.put("large.pdf", data)
  a.disk.put("copy.pdf", data)
  await a.sync([], undefined, false, record)
  const phase = (name: string) => events.filter((event) => event.phase === name)
  assert.deepEqual(
    phase("Scanning").map((e) => [e.done, e.total]),
    [
      [0, 2],
      [1, 2],
    ],
  )
  assert.deepEqual(
    phase("Uploading").map((e) => [e.done, e.total]),
    [
      [0, 2],
      [1, 2],
      [2, 2],
    ],
  )
  events.length = 0
  await b.sync([], undefined, false, record)
  assert.equal(phase("Reading history").at(-1)?.done, 1)
  assert.deepEqual(
    phase("Applying").map((e) => [e.done, e.total]),
    [
      [0, 2],
      [1, 2],
    ],
  )
  assert.deepEqual(
    phase("Downloading")
      .filter((e) => e.path === "large.pdf")
      .map((e) => [e.done, e.total]),
    [
      [0, 3],
      [1, 3],
      [2, 3],
    ],
  )
  assert.deepEqual(b.disk.files.get("large.pdf"), data)
  events.length = 0
  await b.sync([], undefined, false, record)
  assert.equal(phase("Uploading").length + phase("Downloading").length, 0)
})

test("disjoint changes to the same Markdown line and adjacent lines preserve whitespace", () => {
  assert.equal(
    merge("one two three\r\n", "ONE two three\r\n", "one two THREE\r\n").join(""),
    "ONE two THREE\r\n",
  )
  assert.equal(merge("a\nb\n", "x\nb\n", "a\ny\n").join(""), "x\ny\n")
  assert.deepEqual(merge("x\n", "mine\nx\n", "yours\nx\n")[0], {
    base: "",
    local: "mine\n",
    remote: "yours\n",
  })
})
test("two offline clients race independent edits and converge", async (t) => {
  const { a, b } = await setup(t)
  a.disk.put("a.md", "A")
  a.disk.put("b.md", "B")
  await a.sync()
  await b.sync()
  a.disk.put("a.md", "Alice")
  b.disk.put("b.md", "Bob")
  const results = await Promise.all([a.sync(), b.sync()])
  for (const r of results) assert.equal(r.conflicts.length, 0)
  await a.sync()
  await b.sync()
  for (const d of [a, b]) {
    assert.equal(d.disk.text("a.md"), "Alice")
    assert.equal(d.disk.text("b.md"), "Bob")
    assert.equal((await d.sync()).updated, 0)
  }
})
test("concurrent changes and a folder move merge on the stable identity", async (t) => {
  const { a, b } = await setup(t)
  a.disk.put("src/x.md", "top\nmid\nend\n")
  await a.sync()
  await b.sync()
  await a.disk.move("src/x.md", "dst/x.md")
  a.disk.put("dst/x.md", "A\nmid\nend\n")
  b.disk.put("src/x.md", "top\nmid\nB\n")
  await a.sync([{ from: "src", to: "dst" }])
  await b.sync()
  await a.sync()
  for (const d of [a, b]) {
    assert.equal(d.disk.text("dst/x.md"), "A\nmid\nB\n")
    assert.equal(d.disk.text("src/x.md"), null)
  }
})
test("external move without event, stale metadata and attachment block reuse", async (t) => {
  const { a, device, send } = await setup(t)
  let gets = 0,
    puts = 0
  const b = device(new Memory(), async (m, p, d) => {
    if (m === "GET") gets++
    if (m === "PUT") puts++
    return send(m, p, d)
  })
  const blob = new Uint8Array(BLOCK * 2 + 10)
  blob[BLOCK] = 1
  a.disk.put("x.pdf", blob)
  await a.sync()
  await b.sync()
  assert.equal(gets, 3)
  await a.disk.move("x.pdf", "folder/y.pdf")
  await a.sync()
  await b.sync()
  assert.equal(gets, 3)
  const changed = blob.slice()
  changed[1] = 7
  a.disk.files.set("folder/y.pdf", changed)
  await a.sync([], undefined, true)
  await b.sync()
  await b.sync()
  assert.equal(gets, 4)
  assert.equal(puts, 0)
  assert.deepEqual(b.disk.files.get("folder/y.pdf"), changed)
})
test("delete vs edit waits for review. A stale decision cannot erase another edit", async (t) => {
  const { a, b } = await setup(t)
  a.disk.put("a.md", "start")
  await a.sync()
  await b.sync()
  a.disk.files.delete("a.md")
  assert.ok((await a.sync()).waiting)
  await a.sync()
  b.disk.put("a.md", "my edit")
  const [conflict] = (await b.sync()).conflicts
  assert.equal(conflict.reason, "Deletion and edit")
  b.disk.put("a.md", "newer")
  const result = await b.sync([], { choice: "remote", conflict })
  assert.equal(result.resolved, false)
  assert.equal(b.disk.text("a.md"), "newer")
  await b.sync([], { choice: "local", conflict: result.conflicts[0] })
  await a.sync()
  assert.equal(a.disk.text("a.md"), "newer")
  a.disk.files.delete("a.md")
  await a.sync()
  await a.sync()
  await b.sync()
  assert.equal(b.disk.text("a.md"), null)
  assert.ok([...b.disk.files.keys()].some((path) => path.startsWith(".obsync-recovery/")))
})
test("two ambiguous hunks, unrelated files progress, custom resolution propagates", async (t) => {
  const { a, b } = await setup(t)
  a.disk.put("n.md", "a\ngap\nb\n")
  await a.sync()
  await b.sync()
  a.disk.put("n.md", "one\ngap\ntwo\n")
  b.disk.put("n.md", "x\ngap\ny\n")
  b.disk.put("new.md", "new")
  await a.sync()
  const [conflict] = (await b.sync()).conflicts
  assert.equal(conflict.parts?.filter((x) => typeof x !== "string").length, 2)
  await a.sync()
  assert.equal(a.disk.text("new.md"), "new")
  assert.equal(b.disk.text("n.md"), "x\ngap\ny\n")
  await b.sync([], { conflict, choice: "custom", text: "x\ngap\ntwo\n", path: "n.md" })
  await a.sync()
  assert.equal(a.disk.text("n.md"), "x\ngap\ntwo\n")
})
test("lost commit response survives restart and subsequent edits", async (t) => {
  const { a, send, device } = await setup(t)
  const disk = new Memory()
  const b = device(disk, async (m, p, d) => {
    const reply = await send(m, p, d)
    if (p.endsWith("/commit")) throw Error("offline")
    return reply
  })
  disk.put("n.md", "first")
  await assert.rejects(b.sync(), /offline/)
  disk.put("n.md", "second")
  const c = device(disk)
  assert.equal((await c.sync()).conflicts.length, 0)
  await a.sync()
  assert.equal(a.disk.text("n.md"), "second")
})
test("interrupted replacement, one damaged checkpoint, then total cache loss", async (t) => {
  const { a, b, device } = await setup(t)
  a.disk.put("n.md", "one")
  await a.sync()
  await b.sync()
  a.disk.put("n.md", "two")
  await a.sync()
  const orig = b.disk.move.bind(b.disk)
  b.disk.move = async (from, to) => {
    await orig(from, to)
    throw Error("power cut")
  }
  await assert.rejects(b.sync(), /power cut/)
  b.disk.move = orig
  b.disk.slots[0] = "corrupt"
  await device(b.disk).sync()
  assert.equal(b.disk.text("n.md"), "two")
  b.disk.put("n.md", "unsynced")
  b.disk.slots = ["bad", "bad"]
  const rebuilt = await device(b.disk).sync()
  assert.ok(rebuilt.recovered)
  assert.equal(rebuilt.conflicts.length, 1)
  assert.equal(b.disk.text("n.md"), "unsynced")
  assert.equal(a.disk.text("n.md"), "two")
})
test("wrong key, tampered block and rollback stop before writing", async (t) => {
  const { a, send, device } = await setup(t)
  a.disk.put("private.md", "contents")
  await a.sync()
  await assert.rejects(
    device(new Memory(), send, await Keys.from(randomId() + randomId())).sync(),
    /Authentication/,
  )
  const bad = device(new Memory(), async (m, p, d) => {
    const reply = await send(m, p, d)
    if (m === "GET") reply.data[13] ^= 1
    return reply
  })
  await assert.rejects(bad.sync(), /Authentication/)
  assert.equal(bad.disk.files.size, 0)
  const rolled = await setup(t)
  await assert.rejects(rolled.device(a.disk, rolled.send, a.engine.relay.keys).sync(), /rolled back/)
})
test("relay enforces auth, immutable chunks, CAS, and rejects absent dependencies", async (t) => {
  const { send, url } = await setup(t)
  assert.equal((await fetch(url + "/v1/pull", { method: "POST" })).status, 401)
  const id = "a".repeat(64),
    path = "/v1/chunk/" + id
  const payload = utf(JSON.stringify({ body: "b".repeat(64), prev: "0".repeat(64), ids: [id] }))
  assert.equal((await send("POST", "/v1/commit", payload)).status, 422)
  await send("PUT", path, utf("c".repeat(32)))
  await send("PUT", path, utf("d".repeat(32)))
  assert.equal(decode((await send("GET", path)).data), "c".repeat(32))
  assert.equal((await send("POST", "/v1/commit", payload)).status, 200)
  assert.equal((await send("POST", "/v1/commit", payload)).status, 409)
})
test("hidden and traversal paths are rejected", () => {
  for (const path of [
    "../evil",
    "a/../../evil",
    "a//b",
    "/etc/test",
    ".obsidian/test",
    "a/.trash",
    "x\\y",
    "NUL.txt",
  ])
    assert.equal(validPath(path), false)
})

test("failed stage and offline recovery between renames preserve a readable attachment", async (t) => {
  const { a, b, device } = await setup(t)
  a.disk.put("file.bin", "old")
  await a.sync()
  await b.sync()
  a.disk.put("file.bin", "new")
  await a.sync()
  const write = b.disk.write.bind(b.disk)
  b.disk.write = async (path, data) => {
    await write(path, data.slice(0, 1))
    throw Error("disk full")
  }
  await assert.rejects(b.sync(), /disk full/)
  assert.equal(b.disk.text("file.bin"), "old")
  b.disk.write = write
  const move = b.disk.move.bind(b.disk)
  b.disk.move = async (p, q) => {
    await move(p, q)
    if (p === "file.bin") throw Error("crash")
  }
  await assert.rejects(device(b.disk).sync(), /crash/)
  assert.equal(b.disk.text("file.bin"), null)
  b.disk.move = move
  const offline = device(b.disk, async () => {
    throw Error("offline")
  })
  await assert.rejects(offline.sync(), /offline/)
  assert.equal(b.disk.text("file.bin"), "new")
  await device(b.disk).sync()
  assert.equal(b.disk.text("file.bin"), "new")
})
test("rename with overlapping edits remains one conflict after restarting", async (t) => {
  const { a, b, device } = await setup(t)
  a.disk.put("a.md", "start")
  await a.sync()
  await b.sync()
  a.disk.put("a.md", "one")
  await a.sync()
  await b.disk.move("a.md", "b.md")
  b.disk.put("b.md", "two")
  assert.equal((await b.sync([{ from: "a.md", to: "b.md" }])).conflicts.length, 1)
  const c = device(b.disk)
  const [conflict] = (await c.sync()).conflicts
  assert.equal(conflict.local?.path, "b.md")
  await c.sync([], { choice: "custom", conflict, path: "b.md", text: "combined" })
  await a.sync()
  assert.equal(a.disk.text("a.md"), null)
  assert.equal(a.disk.text("b.md"), "combined")
})
test("local edit while downloading does not get overwritten", async (t) => {
  const { a, device, send } = await setup(t)
  const disk = new Memory()
  let race = false
  const b = device(disk, async (m, p, d) => {
    if (race && m === "GET") {
      disk.put("x.md", "user input")
      race = false
    }
    return send(m, p, d)
  })
  a.disk.put("x.md", "initial")
  await a.sync()
  await b.sync()
  a.disk.put("x.md", "incoming")
  await a.sync()
  race = true
  assert.ok((await b.sync()).waiting)
  assert.equal(disk.text("x.md"), "user input")
  assert.equal((await b.sync()).conflicts.length, 1)
})
test("independent identical content coalesces, binary collisions retain both copies", async (t) => {
  const { a, b } = await setup(t)
  for (const d of [a, b]) d.disk.put("image.png", new Uint8Array([0, 255]))
  await a.sync()
  assert.equal((await b.sync()).conflicts.length, 0)
  a.disk.put("image.png", "old A")
  b.disk.put("image.png", "old B")
  await a.sync()
  const [conflict] = (await b.sync()).conflicts
  assert.equal(conflict.parts, undefined)
  await b.sync([], { conflict, choice: "remote" })
  assert.equal(b.disk.text("image.png"), "old A")
  assert.ok(
    [...b.disk.files.keys()].some(
      (path) => path.startsWith(".obsync-recovery/") && b.disk.text(path) === "old B",
    ),
  )
})
test("a vault larger than one batch resumes, with dedup and idle metadata-only polling", async (t) => {
  const { send, device } = await setup(t)
  let gets = 0,
    puts = 0,
    requests = 0
  const spy = async (m: string, p: string, d?: Uint8Array<ArrayBuffer>) => {
    requests++
    if (m === "GET") gets++
    if (m === "PUT") puts++
    return send(m, p, d)
  }
  const a = device(new Memory(), spy)
  for (let i = 0; i < 513; i++) a.disk.put(i + ".md", "identical")
  const first = await a.sync()
  assert.ok(first.waiting)
  assert.equal(first.deferred, 1)
  const last = await a.sync()
  assert.equal(last.updated, 1)
  assert.equal(last.deferred, 0)
  assert.equal(puts, 1)
  assert.equal(gets, 0)
  requests = 0
  await a.sync()
  assert.equal(requests, 1)
})
test("history resurrects an earlier version, while the relay sees no names or plaintext", async (t) => {
  const { a, send } = await setup(t)
  for (const s of ["first unsigned note", "second version"]) {
    a.disk.put("private-file.md", s)
    await a.sync()
  }
  a.disk.files.delete("private-file.md")
  await a.sync()
  await a.sync()
  const versions = await a.engine.history()
  assert.equal(versions.length, 2)
  assert.equal(decode(await a.engine.relay.download(versions[1].file)), "first unsigned note")
  const log = await send("POST", "/v1/pull", utf(JSON.stringify({ seq: 0, hash: "0".repeat(64) })))
  assert.doesNotMatch(decode(log.data), /first unsigned note|private-file/)
  const data = await send("GET", "/v1/chunk/" + versions[1].file.blocks[0])
  assert.equal(new TextDecoder().decode(data.data).includes("first unsigned note"), false)
})
test("interrupted downloads resume from authenticated blocks across a restart", async (t) => {
  const { a, device, send } = await setup(t)
  const data = new Uint8Array(2 * BLOCK + 12)
  data[BLOCK] = 1
  a.disk.put("large.bin", data)
  await a.sync()
  const disk = new Memory()
  let gets = 0
  const b = device(disk, async (m, p, d) => {
    if (m === "GET" && ++gets === 3) throw Error("connection lost")
    return send(m, p, d)
  })
  await assert.rejects(b.sync(), /connection lost/)
  assert.equal(disk.files.size, 0)
  assert.equal(disk.partials.size, 2)
  // One damaged cache entry must be refetched. The good block is reused.
  disk.partials.values().next().value![18] ^= 1
  const c = device(disk, async (m, p, d) => {
    if (m === "GET") gets++
    return send(m, p, d)
  })
  await c.sync()
  assert.equal(gets, 5)
  assert.equal(disk.partials.size, 0)
  assert.deepEqual(disk.files.get("large.bin"), data)
})

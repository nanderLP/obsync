import { events } from "./events.mjs"
import { createServer } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { createHash, timingSafeEqual } from "node:crypto"
import { pathToFileURL } from "node:url"

const digest = (value) => createHash("sha256").update(value).digest()
const validId = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
const genesis = "0".repeat(64)

async function read(req, limit) {
  let n = 0
  const buffers = []
  for await (const part of req) {
    n += part.length
    if (n > limit) throw 413
    buffers.push(part)
  }
  return Buffer.concat(buffers)
}
async function json(req) {
  const data = await read(req, 8 * 1024 * 1024)
  try {
    return JSON.parse(data.toString())
  } catch {
    throw 400
  }
}
function checkIds(ids) {
  if (!Array.isArray(ids) || ids.length > 50000 || !ids.every(validId)) throw 400
}

export function relay(filename, token) {
  if (!token || !/^[a-zA-Z0-9_=-]{32,128}$/.test(token))
    throw Error("Set OBSYNC_TOKEN to a random 32–128 character base64url token")
  const auth = digest("Bearer " + token)
  const authorized = (value) => timingSafeEqual(auth, digest(value))
  const db = new DatabaseSync(filename)
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS chunks(id TEXT PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS log(seq INTEGER PRIMARY KEY, hash TEXT UNIQUE NOT NULL, body TEXT NOT NULL);
  `)
  const query = (sql) => db.prepare(sql)
  const tip = query("SELECT seq,hash FROM log ORDER BY seq DESC LIMIT 1")
  const head = () => tip.get() ?? { seq: 0, hash: genesis }
  const page = query("SELECT seq,hash,body FROM log WHERE seq>? ORDER BY seq LIMIT 128")
  const chunk = query("SELECT body FROM chunks WHERE id=?")
  const has = query("SELECT 1 FROM chunks WHERE id=?")
  const put = query("INSERT OR IGNORE INTO chunks VALUES (?,?)")
  const append = query("INSERT INTO log VALUES (?,?,?)")
  const anchor = query("SELECT hash FROM log WHERE seq=?")

  function commit({ prev, body, ids }) {
    checkIds(ids)
    if (
      !validId(prev) ||
      typeof body !== "string" ||
      body.length < 40 ||
      body.length > 4000000 ||
      !/^[A-Za-z0-9+/]+=*$/.test(body)
    )
      throw 400
    db.exec("BEGIN IMMEDIATE")
    try {
      const current = head()
      if (current.hash !== prev) throw 409
      if (ids.some((id) => !has.get(id))) throw 422
      const hash = digest(body).toString("hex")
      append.run(current.seq + 1, hash, body)
      db.exec("COMMIT")
      return { hash, seq: current.seq + 1 }
    } catch (e) {
      db.exec("ROLLBACK")
      throw e
    }
  }

  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store")
    const send = (data) => {
      res.setHeader("Content-Type", "application/json")
      res.end(JSON.stringify(data))
    }
    try {
      if (!authorized(req.headers.authorization ?? "")) throw 401
      const path = req.url,
        method = req.method
      if (method === "POST" && path === "/v1/pull") {
        const { seq, hash } = await json(req)
        if (!Number.isSafeInteger(seq) || seq < 0) throw 400
        if (!validId(hash) || hash !== (seq === 0 ? genesis : anchor.get(seq)?.hash)) throw 412
        const rows = []
        let size = 0
        for (const row of page.iterate(seq)) {
          rows.push(row)
          size += row.body.length
          if (size >= 2000000) break
        }
        return send({ rows, tip: head() })
      }
      if (method === "POST" && path === "/v1/commit") {
        const { hash, seq } = commit(await json(req))
        send({ hash })
        notify(seq)
        return
      }
      if (method === "POST" && path === "/v1/missing") {
        const ids = await json(req)
        checkIds(ids)
        return send(ids.filter((id) => !has.get(id)))
      }
      const id = /^\/v1\/chunk\/([a-f0-9]{64})$/.exec(path)?.[1]
      if (id && method === "PUT") {
        const data = await read(req, 1048576 + 28)
        if (data.length < 28) throw 400
        put.run(id, data)
        return send(true)
      }
      if (id && method === "GET") {
        const row = chunk.get(id)
        if (!row) throw 404
        res.setHeader("Content-Type", "application/octet-stream")
        return res.end(row.body)
      }
      throw 404
    } catch (error) {
      if (typeof error !== "number") console.error("Storage or transport error", error.code)
      res.statusCode = typeof error === "number" ? error : 500
      res.end()
    }
  })
  const notify = events(server, authorized, () => head().seq)
  server.on("close", () => db.close())
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077)
  const server = relay(process.env.OBSYNC_DB || "obsync.sqlite", process.env.OBSYNC_TOKEN)
  server.listen(Number(process.env.PORT || 8787), process.env.HOST || "127.0.0.1", () =>
    console.log("Obsync listening", server.address()),
  )
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close())
}

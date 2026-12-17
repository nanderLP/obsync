import { WebSocket, WebSocketServer } from "ws"

// A socket is only a wake-up signal. The normal authenticated pull still
// verifies sequence numbers, the previous hash and every encrypted entry.
export function events(server, authorized, sequence) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 256, perMessageDeflate: false })
  const subscribers = new Set()

  server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/v1/events" || sockets.clients.size >= 128) {
      socket.destroy()
      return
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      let alive = true
      let timer = setTimeout(() => ws.terminate(), 5000)
      ws.on("error", () => ws.terminate())
      ws.on("close", () => {
        clearTimeout(timer)
        subscribers.delete(ws)
      })
      ws.on("message", (data, binary) => {
        if (binary) return ws.close(1008)
        const message = data.toString()
        if (subscribers.has(ws)) {
          if (message !== "pong") return ws.close(1008)
          alive = true
          return
        }
        // Browser WebSocket has no Authorization header option. Authenticate
        // in the first frame so credentials stay out of URLs and access logs.
        if (!authorized(message)) return ws.close(1008)
        clearTimeout(timer)
        subscribers.add(ws)
        ws.send("ready:" + sequence())
        timer = setInterval(() => {
          if (!alive || ws.readyState !== WebSocket.OPEN) return ws.terminate()
          alive = false
          ws.send("ping")
        }, 20000)
      })
    })
  })

  // HTTP shutdown alone waits on upgraded connections.
  const close = server.close.bind(server)
  server.close = (callback) => {
    for (const ws of sockets.clients) ws.terminate()
    sockets.close()
    return close(callback)
  }
  return (seq) => {
    for (const ws of subscribers) {
      if (ws.readyState !== WebSocket.OPEN) continue
      if (ws.bufferedAmount > 4096) ws.terminate()
      else ws.send("changed:" + seq)
    }
  }
}

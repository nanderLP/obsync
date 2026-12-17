// The base URL has already passed the same HTTPS/loopback validation as HTTP.
export class LiveUpdates {
  private socket?: WebSocket
  private timer?: ReturnType<typeof setTimeout>
  private attempts = 0
  private closed = false
  private deadline = 0
  connected = false
  constructor(
    private base: string,
    private token: string,
    private hint: (seq: number) => void,
  ) {}

  private arm(ms: number, callback: () => void) {
    clearTimeout(this.timer)
    this.deadline = Date.now() + ms
    this.timer = setTimeout(callback, ms)
  }

  wake() {
    if (this.closed || typeof WebSocket === "undefined") return
    if (this.socket && this.socket.readyState <= 1 && Date.now() < this.deadline) return
    this.disconnect()
    try {
      const socket = (this.socket = new WebSocket(this.base.replace(/^http/, "ws") + "/v1/events"))
      this.arm(10000, () => this.retry())
      socket.onopen = () => socket.send("Bearer " + this.token)
      socket.onclose = socket.onerror = () => this.retry()
      socket.onmessage = ({ data }) => {
        if (this.socket !== socket) return
        this.arm(50000, () => this.retry())
        if (this.connected && data === "ping") {
          socket.send("pong")
          return
        }
        const match = typeof data === "string" && /^(ready|changed):([0-9]{1,16})$/.exec(data)
        if (
          !match ||
          (!this.connected && match[1] !== "ready") ||
          !Number.isSafeInteger(Number(match[2]))
        ) {
          this.retry()
          return
        }
        this.connected = true
        this.attempts = 0
        this.hint(Number(match[2]))
      }
    } catch {
      this.retry()
    }
  }
  private retry() {
    this.disconnect()
    if (this.closed) return
    const delay = Math.min(60000, 1000 * 2 ** Math.min(6, this.attempts++))
    this.arm(delay + (Math.random() * delay) / 4, () => this.wake())
  }
  private disconnect() {
    clearTimeout(this.timer)
    this.connected = false
    const socket = this.socket
    this.socket = undefined
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null
      socket.close()
    }
  }
  stop() {
    this.closed = true
    this.disconnect()
  }
}

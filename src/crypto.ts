export type Bytes = Uint8Array<ArrayBuffer>
export const utf = (text: string) => new TextEncoder().encode(text)
export const decode = (bytes: Bytes) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
export const hex = (bytes: Bytes) => Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join("")
export const randomId = () => hex(crypto.getRandomValues(new Uint8Array(16)))
export const digest = async (value: string) =>
  hex(new Uint8Array(await crypto.subtle.digest("SHA-256", utf(value))))

function base64(bytes: Bytes) {
  const parts: string[] = []
  for (let n = 0; n < bytes.length; n += 16384)
    parts.push(String.fromCharCode(...bytes.subarray(n, n + 16384)))
  return btoa(parts.join(""))
}

export class Keys {
  private constructor(
    private cipher: CryptoKey,
    private mac: CryptoKey,
  ) {}
  static async from(secret: string) {
    if (!/^[a-f0-9]{64}$/.test(secret)) throw Error("Use a 64-character lowercase hex vault key.")
    if (!crypto.subtle) throw Error("Web Crypto unavailable on this device")
    const raw = Uint8Array.from(secret.match(/../g)!, (x) => parseInt(x, 16))
    const material = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"])
    const params = (name: string) => ({
      name: "HKDF",
      hash: "SHA-256",
      salt: utf("obsync/v1"),
      info: utf(name),
    })
    return new Keys(
      await crypto.subtle.deriveKey(
        params("encryption"),
        material,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      ),
      await crypto.subtle.deriveKey(
        params("addressing"),
        material,
        { name: "HMAC", hash: "SHA-256", length: 256 },
        false,
        ["sign"],
      ),
    )
  }
  async id(bytes: Bytes) {
    return hex(new Uint8Array(await crypto.subtle.sign("HMAC", this.mac, bytes)))
  }
  async encrypt(label: string, data: Bytes) {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: utf(label) },
      this.cipher,
      data,
    )
    const result = new Uint8Array(12 + ciphertext.byteLength)
    result.set(iv)
    result.set(new Uint8Array(ciphertext), 12)
    return result
  }
  async decrypt(label: string, data: Bytes) {
    try {
      return new Uint8Array(
        await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: data.subarray(0, 12), additionalData: utf(label) },
          this.cipher,
          data.subarray(12),
        ),
      )
    } catch {
      throw Error("Authentication failed. Check vault key and storage integrity.")
    }
  }
  async seal(label: string, value: unknown) {
    return base64(await this.encrypt(label, utf(JSON.stringify(value))))
  }
  async open(label: string, value: string) {
    const data = Uint8Array.from(atob(value), (c) => c.charCodeAt(0))
    return JSON.parse(decode(await this.decrypt(label, data)))
  }
}

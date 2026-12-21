// Spread verification over an hour of normal polling. Keep a file's slot
// across passes so a busy vault cannot starve rarely edited attachments.
export const hour = 60 * 60 * 1000
export function nextAudit(path: string, now: number) {
  let slot = 0
  for (let i = 0; i < path.length; i++) slot = (Math.imul(slot, 31) + path.charCodeAt(i)) | 0
  // Mix adjacent numeric names before mapping onto the hour.
  const offset = (Math.imul(slot, 0x9e3779b1) >>> 0) % hour
  return now + hour - ((now + hour - offset) % hour)
}

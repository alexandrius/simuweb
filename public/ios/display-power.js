// Serial notifications can arrive split across worker messages.
export function createDisplayPowerTracker() {
  let text = '', awake = null
  return (chunk) => {
    text = (text + chunk).slice(-4096)
    for (const match of text.matchAll(/request_power_change[^\r\n]*?\bpowerstate ([01])\b/g)) {
      awake = match[1] === '1'
    }
    return awake
  }
}

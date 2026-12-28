let ac,
  buf,
  live = false
function noise(hz, end, duration, level, delay = 0, res = 1.5) {
  if (!live) return
  const t = ac.currentTime + delay,
    src = ac.createBufferSource(),
    filter = ac.createBiquadFilter(),
    gain = ac.createGain()
  src.buffer = buf
  filter.type = "bandpass"
  filter.Q.value = res
  filter.frequency.setValueAtTime(hz, t)
  filter.frequency.exponentialRampToValueAtTime(end, t + duration)
  gain.gain.setValueAtTime(0.0001, t)
  gain.gain.exponentialRampToValueAtTime(level, t + Math.min(0.008, duration * 0.06))
  gain.gain.exponentialRampToValueAtTime(0.0001, t + duration)
  src.connect(filter).connect(gain).connect(ac.destination)
  src.start(t, Math.random() * 0.2, duration)
}
function strike(f, l, d, delay = 0) {
  if (!live) return
  const t = ac.currentTime + delay,
    osc = ac.createOscillator(),
    amp = ac.createGain()
  osc.type = "sine"
  osc.frequency.setValueAtTime(f, t)
  osc.frequency.exponentialRampToValueAtTime(f * 0.24, t + d)
  amp.gain.setValueAtTime(0.0001, t)
  amp.gain.linearRampToValueAtTime(l, t + 0.003)
  amp.gain.exponentialRampToValueAtTime(0.0001, t + d)
  osc.connect(amp).connect(ac.destination)
  osc.start(t)
  osc.stop(t + d)
}
function tick() {
  noise(2050, 960, 0.065, 0.135)
  noise(3600, 3600, 0.035, 0.085, 0.032)
}
const sfx = document.querySelector("[data-sfx]")
sfx.onclick = async () => {
  try {
    if (!ac) {
      ac = new AudioContext()
      buf = ac.createBuffer(1, ac.sampleRate, ac.sampleRate)
      const b = buf.getChannelData(0)
      for (let i = 0; i < b.length; i++) b[i] = Math.random() * 2 - 1
    }
    live = !live
    sfx.setAttribute("aria-pressed", String(live))
    if (live) {
      await ac.resume()
      tick()
      strike(440, 0.08, 0.06)
    } else await ac.suspend()
  } catch {
    live = false
    sfx.setAttribute("aria-label", "Sound unavailable")
    sfx.setAttribute("aria-pressed", "false")
  }
}

function pop(f = 435) {
  strike(f, 0.105, 0.128)
  noise(2700, 1080, 0.097, 0.105)
  strike(f * 1.14, 0.04, 0.066, 0.039)
}
function clunk() {
  strike(155, 0.19, 0.16)
  noise(1170, 390, 0.15, 0.21)
  noise(3030, 670, 0.09, 0.16, 0.06)
  strike(380, 0.09, 0.06, 0.08)
}
function readDrive() {
  for (let j = 0; j < 12; j++)
    noise(j % 3 ? 1800 : 430, 430, 0.055, 0.085, 0.13 + j * 0.04 + Math.floor(j / 4) * 0.06, 2)
}

export { clunk, noise, pop, readDrive, strike, tick }

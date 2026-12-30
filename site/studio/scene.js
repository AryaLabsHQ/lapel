import * as T from "three"
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js"
import { githubMark } from "../identity.ts"
import { aimCamera, landscape, portrait, pose, screenTransform } from "./projection.js"
import { $, $$, bootUp, display, go, machine, power, quiet } from "./screen.js"
import { clunk, noise, pop } from "./sound.js"

const canvas = $("#studio"),
  ctx = canvas.getContext("webgl2", { alpha: true, antialias: true, powerPreference: "low-power" })
const PI = Math.PI,
  v = (x, y, z) => new T.Vector3(x, y, z),
  clamp = (x, l = 0, h = 1) => Math.min(h, Math.max(l, x)),
  ease = (x) => clamp(x) ** 2 * (3 - 2 * clamp(x))
let W,
  H,
  turn = 0,
  target = -0.405,
  pitch = 0,
  goal = 0,
  hover = null,
  last = 0
// As startup ends, the computer turns once from the angle of the still to face
// front. Input that needs it to stay put ends the turn, or stops it from starting.
const arrivalStart = 1250,
  arrivalTime = 950
let arrival = { timer: 0, turning: false, yaw: 0, elapsed: 0 }
function hold() {
  clearTimeout(arrival?.timer)
  arrival = null
}
function arrive() {
  // A press can predate this module, so the listeners below would miss it.
  if (quiet.matches || $("main:active")) {
    hold()
    return
  }
  arrival.turning = true
  arrival.yaw = turn
  last = performance.now()
  wake()
}
const home = () => {
  hold()
  restoreDisk()
  target = 0
  goal = 0
  if (!machine.on) bootUp()
  go()
}
const renderer = ctx
  ? new T.WebGLRenderer({ canvas, context: ctx, antialias: true, alpha: true })
  : null
const scene = new T.Scene(),
  camera = new T.PerspectiveCamera(32, 1, 0.1, 80)
const computer = new T.Group()
scene.add(computer)
const standard = (color, roughness = 0.32, metalness = 0.12, extra = {}) =>
  new T.MeshStandardMaterial({ color, roughness, metalness, ...extra })
const plastic = (color, extra = {}) =>
  new T.MeshPhysicalMaterial({
    color,
    clearcoat: 1,
    clearcoatRoughness: 0.12,
    roughness: 0.22,
    metalness: 0.13,
    envMapIntensity: 1.1,
    ...extra,
  })
function tex(w, h, fn) {
  const el = document.createElement("canvas")
  el.width = w
  el.height = h
  const c = el.getContext("2d")
  fn(c, w, h)
  const map = new T.CanvasTexture(el)
  map.colorSpace = T.SRGBColorSpace
  map.anisotropy = 4
  return map
}
function mesh(parent, geo, mat, x, y, z) {
  const m = new T.Mesh(geo, mat)
  m.position.set(x, y, z)
  parent.add(m)
  return m
}
function box(p, w, h, d, r, m, x, y, z, n = 4) {
  return mesh(p, r ? new RoundedBoxGeometry(w, h, d, n, r) : new T.BoxGeometry(w, h, d), m, x, y, z)
}
function disk(p, r, d, m, x, y, z) {
  const obj = mesh(p, new T.CylinderGeometry(r, r, d, 56), m, x, y, z)
  obj.rotation.x = PI / 2
  return obj
}
function hoop(p, r, w, m, x, y, z) {
  return mesh(p, new T.TorusGeometry(r, w, 12, 64), m, x, y, z)
}
function flat(p, w, h, map, x, y, z, opacity = 1) {
  return mesh(
    p,
    new T.PlaneGeometry(w, h),
    new T.MeshBasicMaterial({ map, transparent: true, opacity, depthWrite: false }),
    x,
    y,
    z,
  )
}
const soft = tex(256, 256, (c) => {
  const g = c.createRadialGradient(128, 128, 0, 128, 128, 128)
  g.addColorStop(0, "#071e2af5")
  g.addColorStop(0.48, "#0c2a4490")
  g.addColorStop(1, "#082f4c00")
  c.fillStyle = g
  c.fillRect(0, 0, 256, 256)
})
const glass = plastic(0x00b9cd, {
  transparent: true,
  opacity: 0.44,
  depthWrite: false,
  side: T.DoubleSide,
  roughness: 0.1,
  clearcoat: 1,
  envMapIntensity: 1.54,
})
const accent = plastic(0x0abace),
  deep = standard(0x06627c, 0.32, 0.3),
  metal = standard(0xb4c5cc, 0.24, 0.59),
  pearl = plastic(0xe7eff1, { roughness: 0.37, metalness: 0.08 }),
  ice = plastic(0xd1f6fa, { transparent: true, opacity: 0.58, depthWrite: false }),
  ink = standard(0x152434, 0.52, 0.08),
  black = standard(0x021017, 0.5, 0.15),
  glow = standard(0xb8ffff, 0.23, 0.08, { emissive: 0x12daed, emissiveIntensity: 0.62 })
const colors = [
  [0x00bfda, 0x006985, 0],
  [0x845cff, 0x432678, 74],
  [0xff3576, 0x981542, 146],
  [0xff7b10, 0xb5380d, 204],
  [0x86d827, 0x3c7512, 267],
]
function tint(i) {
  const [a, b, h] = colors[i]
  glass.color.setHex(a)
  accent.color.setHex(a)
  deep.color.setHex(b)
  glow.emissive.setHex(a)
  document.body.style.setProperty("--h", `${h}deg`)
}
function light() {
  const env = tex(1024, 512, (c, w, h) => {
    const sky = c.createLinearGradient(0, 0, 0, h)
    sky.addColorStop(0, "#fcffff")
    sky.addColorStop(0.46, "#758795")
    sky.addColorStop(0.53, "#3a536a")
    sky.addColorStop(0.83, "#d8e6ee")
    sky.addColorStop(1, "#f5f8fc")
    c.fillStyle = sky
    c.fillRect(0, 0, w, h)
    for (const [x, y, a, b] of [
      [5, 132, 103, 160],
      [165, 108, 88, 115],
      [365, 80, 306, 34],
      [840, 94, 99, 190],
      [490, 182, 68, 107],
      [714, 83, 15, 252],
    ]) {
      c.fillStyle = "#fff"
      c.fillRect(x, y, a, b)
      c.fillStyle = "#eefaff"
      c.fillRect(x + a + 7, y, 10, b)
    }
  })
  env.mapping = T.EquirectangularReflectionMapping
  scene.environment = env
  scene.environmentIntensity = 0.74
  scene.add(new T.HemisphereLight(0xf8fcff, 0xb3c8da, 0.99))
  for (const [x, y, z, p] of [
    [-6, 7, 4, 1.39],
    [4, 4, -4, 1.82],
    [3, -2, 5, 0.35],
  ]) {
    const l = new T.DirectionalLight(0xf8fdff, p)
    l.position.set(x, y, z)
    scene.add(l)
  }
}
function shellGeo() {
  const geo = new RoundedBoxGeometry(6.26, 5.04, 5.1, 14, 1.11),
    p = geo.attributes.position
  for (let i = 0; i < p.count; i++) {
    const a = p.getX(i),
      b = p.getY(i),
      z = p.getZ(i),
      f = clamp((1.35 - z) / 3.75)
    p.setXYZ(
      i,
      a * (1 - 0.18 * f * f - 0.02 * b),
      b * (1 - 0.24 * f * f) - 0.18 * f,
      z + (0.12 * f * (a * a + b * b)) / 8,
    )
  }
  geo.computeVertexNormals()
  return geo
}
const hits = []
function hit(m, k) {
  m.userData.key = k
  hits.push(m)
  return m
}
let powerMesh
function body() {
  const C = computer
  const shell = mesh(C, shellGeo(), glass, 0, 0, -0.35)
  shell.renderOrder = 2
  // Long reflected softboxes and fine ribs on the injection-moulded housing.
  const housing = shell.geometry.clone()
  const sheen = tex(512, 512, (c) => {
    const g = c.createLinearGradient(0, 0, 512, 0)
    for (const [n, o] of [
      [0, 0],
      [0.08, 0.04],
      [0.135, 0.68],
      [0.161, 0.22],
      [0.19, 0],
      [0.49, 0.01],
      [0.66, 0.18],
      [0.67, 0.32],
      [0.82, 0.02],
      [1, 0],
    ])
      g.addColorStop(n, `rgba(237,255,255,${o})`)
    c.fillStyle = g
    c.fillRect(0, 0, 512, 512)
    c.fillStyle = "rgba(231,255,255,.17)"
    for (let i = 0; i < 512; i += 7) c.fillRect(i, 0, 1, 512)
  })
  const film = mesh(
    C,
    housing,
    new T.MeshBasicMaterial({ map: sheen, transparent: true, depthWrite: false }),
    0,
    0,
    -0.35,
  )
  film.scale.setScalar(1.002)
  film.renderOrder = 3
  // Inner tube, circuitry and heat fins, visible through the shell.
  box(C, 5.32, 4.07, 1.68, 0.64, deep, 0, 0.18, 0.83)
  const cone = mesh(C, new T.CylinderGeometry(0.73, 2.06, 2.55, 52, 4), metal, 0, 0.17, -0.97)
  cone.rotation.x = -PI / 2
  cone.scale.x = 1.16
  box(C, 4.08, 2.75, 0.29, 0.13, deep, 0, -0.15, -2.17)
  for (let i = 0; i < 21; i++) {
    const x = (i - 10) * 0.174
    box(C, 0.07, 1.88, 0.11, 0.025, i % 4 ? metal : accent, x, 0.09, -2.34, 1)
  }
  box(C, 3.85, 0.58, 0.22, 0.09, ink, 0, -1.18, -2.36)
  for (let i = 0; i < 8; i++)
    box(C, 0.27, 0.18, 0.08, 0.03, metal, (i - 3.5) * 0.4, -1.19, -2.488, 1)
  for (const s of [-1, 1]) {
    box(C, 0.27, 2.57, 2.98, 0.13, deep, s * 2.48, -0.18, -0.38)
    for (let j = 0; j < 22; j++) {
      const t = j / 21
      box(
        C,
        0.105,
        1.85 + 0.34 * Math.sin(t * PI),
        0.045,
        0.02,
        j % 4 === 0 ? ice : metal,
        s * (2.64 - 0.2 * t * t),
        0.1,
        0.92 - 2.76 * t,
        1,
      )
    }
    box(C, 0.09, 0.6, 2.46, 0.04, ink, s * 2.68, -1.31, -0.24)
    for (let j = 0; j < 5; j++)
      box(C, 0.1, 0.29, 0.19, 0.02, metal, s * 2.742, -1.31, -1.06 + 0.38 * j, 2)
    const o = disk(C, 0.68, 0.09, deep, 2.79 * s, 0.25, -0.4)
    o.rotation.set(0, 0, PI / 2)
    const rim = hoop(C, 0.65, 0.045, metal, s * 2.9, 0.25, -0.4)
    rim.rotation.y = PI / 2
    for (const [xx, ww] of [
      [-0.21, 0.19],
      [0.17, 0.2],
    ]) {
      const e = box(C, 0.1, 0.63, ww, 0.04, ice, 2.92 * s, 0.25, -0.4 + xx)
      e.rotation.x = -0.32
    }
  }
  for (let j = -14; j < 15; j++) box(C, 0.068, 0.12, 1.68, 0.03, deep, j * 0.135, 2.2, -0.17, 1)
  const handle = new T.CatmullRomCurve3([
    v(-1.05, 2.36, -0.6),
    v(-0.82, 2.61, -0.65),
    v(-0.55, 2.69, -0.65),
    v(0.55, 2.69, -0.65),
    v(0.82, 2.61, -0.65),
    v(1.05, 2.36, -0.6),
  ])
  mesh(C, new T.TubeGeometry(handle, 40, 0.126, 16), glass, 0, 0, 0)
  // Moulded foot and layered fascia.
  box(C, 4.98, 0.49, 3.34, 0.23, deep, 0, -2.49, 0.05)
  box(C, 5.12, 0.41, 3.58, 0.19, ice, 0, -2.54, 0.11)
  box(C, 3.7, 0.32, 1.62, 0.15, pearl, 0, -2.59, 1.14)
  box(C, 6.2, 5.035, 1.02, 0.5, accent, 0, 0, 1.52, 9)
  box(C, 6.11, 4.92, 0.89, 0.435, ice, 0, 0, 1.69, 9)
  box(C, 5.78, 4.65, 0.66, 0.325, pearl, 0, -0.003, 1.866, 9)
  box(C, 5.35, 3.71, 0.38, 0.187, metal, 0, 0.32, 2.067, 7)
  box(C, 5.23, 3.59, 0.3, 0.147, ink, 0, 0.32, 2.144, 7)
  box(C, 5.12, 3.5, 0.22, 0.107, black, 0, 0.32, 2.201, 6)
  const speaker = tex(256, 256, (c) => {
    c.beginPath()
    c.arc(128, 128, 124, 0, PI * 2)
    c.clip()
    c.fillStyle = "#bad0da"
    c.fillRect(0, 0, 256, 256)
    for (let j = 0; j < 22; j++)
      for (let i = 0; i < 22; i++) {
        const x = i * 12 + (j % 2) * 6,
          y = j * 12
        c.fillStyle = "#ffffff"
        c.beginPath()
        c.arc(x, y + 2, 4.8, 0, PI * 2)
        c.fill()
        c.fillStyle = "#244455"
        c.beginPath()
        c.arc(x, y, 4.3, 0, PI * 2)
        c.fill()
      }
  })
  for (const x of [-2.33, 2.33]) {
    disk(C, 0.368, 0.072, metal, x, -1.862, 2.208)
    hoop(C, 0.35, 0.026, pearl, x, -1.862, 2.25)
    flat(C, 0.69, 0.69, speaker, x, -1.862, 2.253)
  }
  box(C, 2.75, 0.195, 0.11, 0.052, metal, 0, -1.841, 2.175)
  box(C, 2.57, 0.094, 0.064, 0.03, black, 0, -1.841, 2.222)
  box(C, 0.114, 0.025, 0.024, 0.01, glow, -1.42, -1.84, 2.207)
  hoop(C, 0.175, 0.026, metal, 1.656, -1.84, 2.218)
  powerMesh = hit(disk(C, 0.152, 0.096, glow, 1.656, -1.84, 2.228), "power")
  const symbol = tex(128, 128, (c) => {
    c.strokeStyle = "#104b5d"
    c.lineWidth = 9
    c.lineCap = "round"
    c.beginPath()
    c.arc(64, 69, 39, -0.91, 4.05)
    c.moveTo(64, 20)
    c.lineTo(64, 66)
    c.stroke()
  })
  flat(C, 0.24, 0.24, symbol, 1.656, -1.84, 2.278)
  const badge = tex(256, 64, (c) => {
    c.font = "600 52px Helvetica Neue,Arial"
    c.textAlign = "center"
    c.fillStyle = "#577888"
    c.fillText("Lapel", 128, 49)
  })
  flat(C, 0.64, 0.16, badge, 0, -2.128, 2.205)
}
function label(number, art) {
  return tex(600, 362, (c, w, h) => {
    c.fillStyle = "#efeada"
    c.fillRect(0, 0, w, h)
    c.fillStyle = "#14161a"
    c.fillRect(28, 286, 544, 5)
    c.font = "26px 'IBM Plex Mono', monospace"
    c.fillText(`LAPEL                  ${number}`, 28, 332)
    art(c)
  })
}
// Set a word in the poster face, stretched to fill its width.
function word(c, text, size, x, width) {
  c.font = `${size}px Anton, Impact, sans-serif`
  c.save()
  c.translate(x, 249)
  c.scale(width / c.measureText(text).width, 1)
  c.fillText(text, 0, 0)
  c.restore()
}
const docsLabel = () =>
  label("01", (c) => {
    word(c, "DOCS", 187, 25, 545)
    c.translate(496, 85)
    c.rotate(-0.22)
    c.fillStyle = "#70bcff"
    c.beginPath()
    c.arc(0, 0, 72, 0, PI * 2)
    c.fill()
    c.lineWidth = 5
    c.stroke()
    c.strokeStyle = "#111517"
    c.lineCap = "round"
    c.lineWidth = 8
    c.beginPath()
    c.moveTo(-20, -23)
    c.lineTo(-43, 0)
    c.lineTo(-20, 23)
    c.moveTo(20, -23)
    c.lineTo(43, 0)
    c.lineTo(20, 23)
    c.moveTo(9, -34)
    c.lineTo(-9, 34)
    c.stroke()
  })
const githubLabel = () =>
  label("02", (c) => {
    word(c, "GITHUB", 150, 262, 310)
    c.translate(28, 36)
    c.scale(213 / 16, 213 / 16)
    c.fill(new Path2D(githubMark))
  })
// Both disks lean outward from the middle of the desk.
const floppy = (key, side) => ({
  link: $(`#keys [data-floppy="${key}"]`),
  group: new T.Group(),
  rest: v(side * 1.01, -2.682, 2.87),
  tilt: new T.Euler(-0.42, side * -0.14, side * -0.13, "YXZ"),
  shadow: null,
  lift: 0,
})
const floppies = {
  docs: floppy("docs", -1),
  github: floppy("github", 1),
}
function buildFloppy(key, color, map) {
  const { group: p, rest } = floppies[key]
  scene.add(p)
  hit(box(p, 1.51, 1.53, 0.105, 0.05, plastic(color, { roughness: 0.36 }), 0, 0, 0), key)
  box(p, 1.02, 0.49, 0.025, 0.012, ink, 0, 0.51, 0.057)
  box(p, 0.925, 0.46, 0.024, 0.01, metal, -0.035, 0.525, 0.076)
  box(p, 0.198, 0.366, 0.015, 0.006, ink, -0.276, 0.522, 0.096)
  box(p, 1.295, 0.85, 0.019, 0.009, ink, 0, -0.225, 0.055)
  flat(p, 1.264, 0.804, map, 0, -0.225, 0.07)
  for (const t of [-1, 1]) box(p, 0.086, 0.117, 0.012, 0.004, black, 0.674 * t, -0.603, 0.06)
  const shadow = flat(scene, 2.4, 0.55, soft, rest.x, -3.346, rest.z - 0.08)
  shadow.renderOrder = -2
  floppies[key].shadow = shadow
}
let pickup = null,
  opening = null,
  openTimer = 0,
  frame = 0,
  lastHover = 0,
  drag = null
const narrow = matchMedia("(max-width:760px),(max-aspect-ratio:1/1)")
const currentFrame = () => (narrow.matches ? portrait : landscape)
const homeYaw = () => currentFrame().yaw
function refreshKey(el, world) {
  const p = world.project(camera)
  el.style.left = `${(p.x + 1) * 50}%`
  el.style.top = `${(1 - p.y) * 50}%`
}
function project() {
  const front = v(0, 0, 1)
    .applyQuaternion(computer.quaternion)
    .dot(
      camera.position
        .clone()
        .sub(computer.localToWorld(v(0, 0.32, 2.32)))
        .normalize(),
    )
  display.style.visibility = front > 0.035 ? "visible" : "hidden"
  display.style.transform = screenTransform(camera, computer, W, H)
  refreshKey($("#switch"), powerMesh.getWorldPosition(new T.Vector3()))
  for (const { link, group } of Object.values(floppies)) refreshKey(link, group.position.clone())
}
function resize() {
  W = canvas.clientWidth
  H = canvas.clientHeight
  aimCamera(camera, W, H, currentFrame())
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.75, 2048 / Math.max(W, H)))
  renderer.setSize(W, H, false)
  wake()
}
function adjust(i) {
  machine.color = i
  tint(i)
  for (const [j, button] of $$(".color").entries())
    button.setAttribute("aria-pressed", String(i === j))
  pop(445 + i * 70)
  wake()
}
const insertTime = 320
const progress = (now) =>
  opening && !quiet.matches ? clamp((now - opening.start) / insertTime) : 0
const lifted = (floppy) => (floppies[hover] === floppy && !opening && !quiet.matches ? 1 : 0)
function insert(floppy) {
  // A second activation skips ahead, and retries a navigation the reader stopped.
  if (opening?.floppy === floppy) {
    follow()
    return
  }
  clearTimeout(openTimer)
  opening = { floppy, start: performance.now(), from: pickup }
  hover = null
  canvas.style.cursor = "grab"
  // Bring the drive into view only when the computer faces away.
  if (Math.cos(target) < 0.26) {
    target = homeYaw()
    goal = 0
  }
  if (quiet.matches) seatDisk()
  else {
    noise(1500, 3100, 0.2, 0.09)
    // A timer keeps the link working even if rendering stalls.
    openTimer = setTimeout(seatDisk, insertTime)
  }
  wake()
}
function seatDisk() {
  clunk()
  // Let the click sound before the page unloads.
  openTimer = setTimeout(follow, 110)
}
function follow() {
  clearTimeout(openTimer)
  location.assign(opening.floppy.link.href)
}
function restoreDisk() {
  clearTimeout(openTimer)
  opening = null
  wake()
}
function motion(floppy, now) {
  const { group: p, rest, tilt, shadow } = floppy,
    inserted = opening?.floppy === floppy,
    u = inserted ? progress(now) : 0,
    q = ease(u / 0.6),
    z = ease((u - 0.5) / 0.5)
  floppy.lift += (lifted(floppy) - floppy.lift) * 0.24
  const { lift } = floppy
  p.visible = u < 1
  p.position.copy(rest)
  p.rotation.copy(tilt)
  p.position.y += lift * 0.23
  p.rotation.x += lift * 0.18
  p.position.z += lift * 0.11
  if (floppies[drag?.selected] === floppy && drag.moved && !opening) {
    p.position.x += drag.dx * drag.unit
    p.position.y -= drag.dy * drag.unit
    p.position.z += 0.26
    p.rotation.z *= 0.38
  }
  if (inserted && !quiet.matches) {
    if (opening.from) p.position.copy(opening.from)
    p.position.lerp(computer.localToWorld(v(0, -1.841, 3.18 - z * 1.98)), q)
    p.position.y += 0.25 * Math.sin(PI * q)
    const end = computer.quaternion
      .clone()
      .multiply(new T.Quaternion().setFromAxisAngle(v(1, 0, 0), -PI / 2))
    p.quaternion.slerp(end, q)
  }
  shadow.visible = p.visible
  shadow.material.opacity = 0.6 * (1 - q) * (1 - lift * 0.6)
}
function paint(now) {
  frame = 0
  if (!renderer) return
  const dt = Math.min(70, now - last)
  last = now
  const blend = quiet.matches || drag ? 1 : 1 - Math.exp(-dt * 0.013)
  if (arrival?.turning) {
    // Count capped frame time so a stalled frame cannot skip part of the turn.
    arrival.elapsed += dt
    turn = target = arrival.yaw * (1 - ease(arrival.elapsed / arrivalTime))
    if (arrival.elapsed >= arrivalTime) arrival = null
  } else turn += (target - turn) * blend
  pitch += (goal - pitch) * blend
  pose(computer, turn, pitch)
  const inserting = opening && !quiet.matches && progress(now) < 1
  glow.emissiveIntensity = machine.on
    ? inserting
      ? 0.55 + 0.48 * Math.sin(now * 0.054)
      : 0.52
    : 0.01
  for (const floppy of Object.values(floppies)) motion(floppy, now)
  flight(now)
  project()
  if (flying) {
    fxScene.add(morpho)
    if (fx.width !== canvas.width || fx.height !== canvas.height) {
      fx.width = canvas.width
      fx.height = canvas.height
    }
    renderer.render(fxScene, camera)
    fxContext.clearRect(0, 0, fx.width, fx.height)
    fxContext.drawImage(canvas, 0, 0)
  } else if (morpho.parent === fxScene) {
    scene.add(morpho)
    fxContext.clearRect(0, 0, fx.width, fx.height)
  }
  renderer.render(scene, camera)
  if (
    arrival?.turning ||
    flying ||
    inserting ||
    Math.abs(target - turn) > 0.0003 ||
    Math.abs(pitch - goal) > 0.0003 ||
    Object.values(floppies).some((floppy) => Math.abs(lifted(floppy) - floppy.lift) > 0.003)
  )
    wake()
}
function wake() {
  if (!frame && renderer) frame = requestAnimationFrame(paint)
}
const picking = new T.Raycaster(),
  uv = new T.Vector2()
function pick(e) {
  uv.set((e.clientX / W) * 2 - 1, 1 - ((e.clientY + window.scrollY) / H) * 2)
  picking.setFromCamera(uv, camera)
  const m = picking
    .intersectObjects(hits, false)
    .find((r) => r.object.parent.visible && r.object.visible)
  if (!m) return null
  const k = m.object.userData.key
  return !(k in floppies) && Math.cos(turn) < 0.26 ? null : k
}
// Capture runs before the handlers here and in screen.js, so a drag starts from
// a still computer. Clicks also cover the keyboard.
for (const type of ["pointerdown", "click"]) $("main").addEventListener(type, hold, true)
canvas.onpointerdown = (e) => {
  if (e.button !== 0 || !e.isPrimary) return
  const selected = pick(e)
  drag = {
    dx: 0,
    dy: 0,
    unit: (2 * 13 * Math.tan((camera.fov * PI) / 360)) / H,
    x: e.clientX,
    y: e.clientY,
    turn,
    angle: pitch,
    selected,
    moved: false,
  }
  canvas.setPointerCapture(e.pointerId)
}
canvas.onpointermove = (e) => {
  if (!e.isPrimary) return
  if (!drag) {
    const h = pick(e)
    if (h !== hover) {
      hover = h
      canvas.style.cursor = h === null ? "grab" : "pointer"
      if (h !== null && performance.now() - lastHover > 80) {
        lastHover = performance.now()
        noise(3200, 2100, 0.043, 0.06)
      }
      wake()
    }
    return
  }
  const dx = e.clientX - drag.x,
    dy = e.clientY - drag.y
  if (Math.hypot(dx, dy) > 5) drag.moved = true
  if (!drag.moved) return
  if (drag.selected in floppies) {
    drag.dx = dx
    drag.dy = dy
    wake()
    return
  }
  target = drag.turn + (dx * 5.8) / Math.min(W, H)
  goal = clamp(drag.angle + (dy * 2) / H, -0.52, 0.51)
  wake()
}
canvas.onpointerup = (e) => {
  if (!drag || !e.isPrimary) return
  const { selected, moved } = drag
  drag = null
  const floppy = floppies[selected]
  if (floppy) {
    pickup = moved ? floppy.group.position.clone() : null
    // Go through the link so modified clicks open a tab as usual.
    floppy.link.dispatchEvent(new MouseEvent("click", e))
    pickup = null
    wake()
  } else if (selected === "flight" && !moved) {
    flutter()
    wake()
  } else if (!moved && selected === "power") {
    power()
    wake()
  } else if (!moved) {
    target = homeYaw()
    goal = 0
    wake()
  } else {
    while (target > PI) {
      turn -= 2 * PI
      target -= 2 * PI
    }
    while (target < -PI) {
      turn += 2 * PI
      target += 2 * PI
    }
    if (Math.abs(target) < 0.21) target = 0
    if (Math.abs(goal) < 0.08) goal = 0
    wake()
  }
}
canvas.onpointercancel = () => {
  drag = null
  wake()
}
canvas.onpointerleave = () => {
  hover = null
  wake()
}
$("#turn").onclick = () => {
  hold()
  target = Math.abs(target) < 1.7 ? -PI + 0.38 : homeYaw()
  goal = 0
  noise(900, 180, 0.38, 0.115)
  wake()
}
$("#switch").onclick = () => {
  power()
  wake()
}
for (const floppy of Object.values(floppies))
  floppy.link.onclick = (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    e.preventDefault()
    insert(floppy)
  }
// Back can restore this page exactly as it was left, with the disk in the drive.
window.addEventListener("pageshow", (e) => {
  if (e.persisted) restoreDisk()
})
for (const button of $$("[data-home],.brand"))
  button.onclick = (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    e.preventDefault()
    pop()
    home()
    wake()
  }
for (const [i, button] of $$(".color").entries()) button.onclick = () => adjust(i)
document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return
  if (e.key === "Escape") {
    home()
    wake()
  }
  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    hold()
    target += e.key === "ArrowLeft" ? -0.32 : 0.32
    wake()
  }
})
const fxScene = new T.Scene(),
  fx = $("#fx"),
  fxContext = fx.getContext("2d")
let flying = false,
  depart = 0,
  morpho = new T.Group(),
  wings = [],
  flightButton = $("#butterfly")
const perch = v(-1.666, -1.846, 2.32)
function butterfly() {
  scene.add(morpho)
  const wing = tex(400, 500, (c) => {
    const shape = new Path2D(
      "M9 266Q121 58 333 14C414 1 391 127 346 204Q307 268 244 274C346 312 299 434 228 446Q205 473 179 453Q162 485 124 467Q74 451 9 266Z",
    )
    c.fillStyle = "#fffde1"
    c.strokeStyle = "#fffde1"
    c.lineWidth = 22
    c.stroke(shape)
    c.fill(shape)
    c.clip(shape)
    const g = c.createRadialGradient(23, 273, 15, 85, 250, 278)
    g.addColorStop(0, "#001339")
    g.addColorStop(0.42, "#008ae7")
    g.addColorStop(0.72, "#19e3ff")
    g.addColorStop(0.88, "#2038b2")
    g.addColorStop(1, "#020f35")
    c.fillStyle = g
    c.fillRect(0, 0, 400, 500)
    c.strokeStyle = "#031737"
    c.lineWidth = 42
    c.stroke(shape)
    for (const [x, y] of [
      [331, 25],
      [396, 64],
      [391, 142],
      [354, 210],
      [332, 249],
      [244, 274],
      [318, 340],
      [273, 399],
      [233, 456],
      [165, 451],
      [115, 462],
    ]) {
      c.beginPath()
      c.moveTo(4, 266)
      c.quadraticCurveTo(x * 0.52, 207 + y * 0.21, x, y)
      c.lineWidth = y === 274 ? 19 : 7
      c.stroke()
      c.fillStyle = "#fffdcc"
      c.beginPath()
      c.arc(x * 0.91, y * 0.87 + 31, 9, 0, PI * 2)
      c.fill()
    }
  })
  for (const side of [-1, 1]) {
    const group = new T.Group()
    morpho.add(group)
    const g = new T.PlaneGeometry(0.222, 0.278, 8, 8)
    g.translate(0.111, 0.009, 0)
    const o = mesh(
      group,
      g,
      new T.MeshBasicMaterial({ map: wing, side: T.DoubleSide, transparent: true, alphaTest: 0.3 }),
      0,
      0,
      0,
    )
    o.scale.x = side
    wings.push(group)
  }
  hit(
    box(
      morpho,
      0.49,
      0.39,
      0.03,
      0,
      new T.MeshBasicMaterial({ colorWrite: false, depthWrite: false }),
      0,
      0,
      0,
    ),
    "flight",
  )
  const body = disk(morpho, 0.016, 0.025, ink, 0, 0, 0.014)
  body.scale.z = 5
  flightButton.onclick = flutter
}
function flutter() {
  if (!renderer || flying) return
  if (quiet.matches) {
    pop()
    adjust((machine.color + 1) % 5)
    return
  }
  flying = true
  depart = performance.now()
  for (let i = 0; i < 6; i++) noise(2100, 640, 0.19, 0.055, i * 0.105)
  wake()
}
function flight(now) {
  const home = computer.localToWorld(perch.clone()),
    u = flying ? clamp((now - depart) / 3300) : 0,
    t = PI * 2 * u,
    w = Math.sin(u * PI)
  morpho.position.copy(home)
  morpho.position.x += w * (-1.22 + 2.57 * Math.sin(t * 1.38))
  morpho.position.y += w * (4.53 - 1.6 * Math.sin(t * 1.42))
  morpho.position.z += w * 1.25
  morpho.scale.setScalar(1 + w * 1.45)
  morpho.quaternion.copy(computer.quaternion)
  morpho.rotateZ(-0.28 + 0.68 * Math.sin(2 * t))
  morpho.rotateX(0.15 + w * 0.14)
  for (const [j, wing] of wings.entries()) {
    wing.rotation.y = (j ? 1 : -1) * (0.18 + w * (0.28 + 0.77 * Math.sin(t * 14)))
  }
  refreshKey(flightButton, morpho.position.clone())
  if (u === 1) {
    flying = false
    pop(640)
  }
}

function init() {
  document.body.classList.add("interactive")
  if (!renderer) return
  light()
  body()
  butterfly()
  buildFloppy("docs", 0x287ec5, docsLabel())
  buildFloppy("github", 0x0c0e11, githubLabel())
  flat(scene, 7.95, 1.77, soft, 0, -2.09, -0.3, 0.59).renderOrder = -1
  flat(scene, 7.3, 0.76, soft, 0, -2.09, 0.38, 0.92).renderOrder = -2
  document.body.classList.add("rendered")
  resize()
  window.addEventListener("resize", resize)
  turn = homeYaw()
  target = homeYaw()
  paint(performance.now())
  if (!arrival) return
  // The CSS startup began at first paint. Once finished, it is no longer listed.
  const elapsed = $("#boot").getAnimations()[0]?.currentTime ?? arrivalStart
  arrival.timer = setTimeout(arrive, Math.max(0, arrivalStart - elapsed))
}
Promise.allSettled([
  document.fonts.load("187px Anton"),
  document.fonts.load("26px 'IBM Plex Mono'"),
]).then(init)

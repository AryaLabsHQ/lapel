import { clunk, noise, pop, readDrive, strike, tick } from "./sound.js"

const $ = (s) => document.querySelector(s),
  $$ = (s) => Array.from(document.querySelectorAll(s)),
  quiet = matchMedia("(prefers-reduced-motion:reduce)")

const panel = $("#window"),
  display = $("#screen"),
  boot = $("#boot"),
  sleep = $("#sleep")
const machine = { on: true, color: 0, startup: 0 }
function bootUp() {
  machine.on = true
  $("#switch").setAttribute("aria-pressed", "true")
  sleep.hidden = true
  boot.classList.remove("startup")
  boot.hidden = false
  display.inert = true
  const token = ++machine.startup
  if (!quiet.matches) {
    display.animate(
      [
        { clipPath: "inset(49.7% 47%)", filter: "brightness(3)" },
        { clipPath: "inset(49% 0)", offset: 0.32 },
        { clipPath: "inset(0)", filter: "brightness(1)" },
      ],
      { duration: 420 },
    )
    $("#boot b").animate(
      [
        { transform: "scaleX(0)" },
        { transform: "scaleX(.22)", offset: 0.35 },
        { transform: "scaleX(.28)", offset: 0.54 },
        { transform: "scaleX(1)" },
      ],
      { duration: 1450, easing: "ease-in-out" },
    )
  }
  noise(120, 2250, 0.6, 0.18)
  strike(187, 0.11, 0.4)
  readDrive()
  setTimeout(
    () => {
      if (machine.startup !== token) return
      boot.hidden = true
      display.inert = false
      pop(710)
      if (!quiet.matches)
        panel.animate(
          [
            { opacity: 0, transform: "scale(.91)" },
            { opacity: 1, transform: "none" },
          ],
          { duration: 290, easing: "ease-out" },
        )
    },
    quiet.matches ? 0 : 1490,
  )
}
function power() {
  if (!machine.on) {
    bootUp()
    return
  }
  machine.startup++
  machine.on = false
  $("#switch").setAttribute("aria-pressed", "false")
  display.inert = true
  clunk()
  sleep.hidden = false
  if (!quiet.matches)
    sleep.animate([{ transform: "scaleY(0)" }, { transform: "scaleY(1)" }], {
      duration: 260,
      easing: "ease-out",
    })
  noise(5600, 150, 0.35, 0.12)
}
function go() {
  resetWindow()
  panel.hidden = false
  $("#openhome").hidden = true
  if (!quiet.matches)
    display.animate([{ filter: "brightness(1.5)" }, { filter: "none" }], { duration: 240 })
}
const zoom = $(".lights button[aria-pressed]")
function resetWindow() {
  panel.classList.remove("big")
  zoom.setAttribute("aria-pressed", "false")
  panel.style.left = ""
  panel.style.top = ""
}
for (const b of $$(".lights button")) {
  b.onclick = () => {
    pop()
    if (b === zoom) {
      zoom.setAttribute("aria-pressed", String(panel.classList.toggle("big")))
      return
    }
    resetWindow()
    panel.hidden = true
    $("#openhome").hidden = false
    $("#openhome").focus({ preventScroll: true })
  }
}
function clock() {
  $("time").textContent = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  })
}
clock()
setInterval(clock, 15000)
function local(e) {
  const b = display.getBoundingClientRect()
  return [((e.clientX - b.left) * 900) / b.width, ((e.clientY - b.top) * 605) / b.height]
}
function slide(el, get, set, activate) {
  let drag
  el.onpointerdown = (e) => {
    if (e.target.closest(".lights")) return
    const [x, y] = local(e),
      [a, b] = get()
    drag = { x, y, a, b, moved: false }
    el.setPointerCapture(e.pointerId)
  }
  el.onpointermove = (e) => {
    if (!drag) return
    const [x, y] = local(e),
      dx = x - drag.x,
      dy = y - drag.y
    if (Math.hypot(dx, dy) < 7 && !drag.moved) return
    drag.moved = true
    set(drag.a + dx, drag.b + dy)
  }
  el.onpointerup = () => {
    if (!drag) return
    if (drag.moved) tick()
    else activate?.()
    drag = null
  }
  el.onpointercancel = () => (drag = null)
  if (activate)
    el.onclick = (e) => {
      if (e.detail === 0) activate()
    }
}
slide(
  $(".titlebar"),
  () => [panel.offsetLeft, panel.offsetTop],
  (x, y) => {
    panel.style.left = `${Math.max(2, Math.min(170, x))}px`
    panel.style.top = `${Math.max(54, Math.min(178, y))}px`
  },
)

const targets = ["Chrome", "Firefox", "Safari"]
let selected = 0
for (const sticker of $$("#marks button")) {
  slide(
    sticker,
    () => [sticker.offsetLeft, sticker.offsetTop],
    (x, y) => {
      sticker.style.left = `${Math.min(839, Math.max(61, x))}px`
      sticker.style.top = `${Math.min(545, Math.max(115, y))}px`
    },
    () => {
      clunk()
      if (sticker.id === "seal") {
        selected = (selected + 1) % targets.length
        const browser = targets[selected]
        sticker.querySelector("text:last-child").textContent = browser.toUpperCase()
        sticker.setAttribute("aria-label", `Cycle browser sticker, ${browser}`)
      } else {
        const pressed = sticker.getAttribute("aria-pressed") !== "true"
        sticker.setAttribute("aria-pressed", String(pressed))
        if (sticker.id === "globe") document.body.classList.toggle("pink", pressed)
      }
      if (!quiet.matches)
        sticker.animate([{ scale: ".9" }, { scale: "1.1" }, { scale: "1" }], { duration: 210 })
    },
  )
}

export { $, $$, bootUp, display, go, machine, power, quiet }

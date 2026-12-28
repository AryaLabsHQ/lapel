import { chromium } from "playwright"

// Capture only the transparent case and disks. The screen stays live HTML.
const url = new URL(process.argv[2] ?? "http://127.0.0.1:4321/")
if (!["127.0.0.1", "localhost"].includes(url.hostname)) throw new Error("Use the local preview")
const browser = await chromium.launch({
  channel: "chromium",
  args: ["--enable-unsafe-swiftshader"],
})
try {
  for (const [width, height, file] of [
    [970, 938, "studio"],
    [796, 1150, "studio-narrow"],
  ] as const) {
    const page = await browser.newPage({
      viewport: { width, height },
      deviceScaleFactor: 1.75,
      reducedMotion: "reduce",
    })
    await page.addInitScript(() => {
      HTMLCanvasElement.prototype.getContext = new Proxy(HTMLCanvasElement.prototype.getContext, {
        apply(get, canvas, args) {
          if (args[0] === "webgl2") args[1] = { ...args[1], preserveDrawingBuffer: true }
          return Reflect.apply(get, canvas, args)
        },
      })
    })
    await page.goto(url.href)
    await page.locator("body.rendered").waitFor()
    const data = await page.locator("canvas#studio").evaluate((element) => {
      if (!(element instanceof HTMLCanvasElement)) throw new Error("Missing 3D canvas")
      return element.toDataURL("image/webp", 0.94)
    })
    await page.close()
    const prefix = "data:image/webp;base64,"
    if (!data.startsWith(prefix)) throw new Error("Could not capture WebP")
    await Bun.write(
      `${import.meta.dir}/public/${file}.webp`,
      Buffer.from(data.slice(prefix.length), "base64"),
    )
  }
} finally {
  await browser.close()
}

import * as Chrome from "@lapeljs/core/chrome"

export const Reader = Chrome.Overlay("Reader", {
  entry: "./overlay.ts",
  injection: "automatic",
  world: "isolated",
  matches: ["https://journal.example.test/essays/*"],
  runAt: "document_idle",
})

export const readers = [Reader] as const

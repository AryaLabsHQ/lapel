import { Schema } from "effect"

export const Clip = Schema.Struct({
  kind: Schema.Literals(["page", "selection", "element"]),
  markdown: Schema.String.check(Schema.isPattern(/\S/)),
  title: Schema.String,
  url: Schema.String,
  capturedAt: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8_640_000_000_000_000 })),
})
export type Clip = typeof Clip.Type

export function filename(title: string) {
  // Reserve space for the extension even on filesystems with a 255-byte limit.
  const name = title.replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]+/gu, "-").replace(/^[.\s]+|[.\s]+$/g, "")
  const stem = Array.from(name).slice(0, 60).join("").trimEnd() || "document"
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(stem)
  return `${reserved ? "_" : ""}${stem}.md`
}

export class ConversionError extends Schema.TaggedError<ConversionError>()("ConversionError", {
  reason: Schema.Literals(["NoSelection", "Empty", "Unreadable"]),
}) {}

import * as Schema from "effect/Schema"
import { ScreenshotName } from "../testing/controls.ts"
import { Revision } from "./trace-protocol.ts"

export const maxPngBytes = 8 * 1024 * 1024
export const maxPixels = 4096 * 4096
export const maxEdge = 8192
const dimension = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxEdge }))
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const VisualReceipt = Schema.Struct({
  id: ScreenshotName,
  persisted: Schema.Boolean,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxPngBytes })),
  width: dimension,
  height: dimension,
  sha256: Revision,
  baselineSha256: Schema.optionalKey(Revision),
  baselineWidth: Schema.optionalKey(dimension),
  baselineHeight: Schema.optionalKey(dimension),
  threshold: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  maxDiffPixels: Schema.optionalKey(count),
  diffPixels: Schema.optionalKey(count),
  matched: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter((value) => {
    const { width, height, baselineWidth, baselineHeight, diffPixels, maxDiffPixels, matched } =
      value
    if (width * height > maxPixels) return false
    if (value.baselineSha256 === undefined)
      return (
        baselineWidth === undefined &&
        baselineHeight === undefined &&
        value.threshold === undefined &&
        maxDiffPixels === undefined &&
        diffPixels === undefined &&
        matched === undefined
      )
    if (
      !value.persisted ||
      !baselineWidth ||
      !baselineHeight ||
      baselineWidth * baselineHeight > maxPixels ||
      maxDiffPixels === undefined ||
      value.threshold === undefined
    )
      return false
    if (baselineWidth !== width || baselineHeight !== height)
      return diffPixels === undefined && matched === false
    if (diffPixels === undefined || diffPixels > width * height) return false
    const withinTolerance = diffPixels <= maxDiffPixels
    return matched === withinTolerance
  }),
)
export type VisualReceipt = typeof VisualReceipt.Type

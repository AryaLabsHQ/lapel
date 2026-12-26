import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Clip } from "./Clip.ts"

// Redact message, model and command data. The preview still needs the text.
export const Preview = Schema.Redacted(Clip)
export const PanelModel = Schema.Struct({
  clip: Schema.NullOr(Preview),
  shortcut: Schema.String,
  showShortcutHelp: Schema.Boolean,
  busy: Schema.Boolean,
  copied: Schema.Boolean,
  unsaved: Schema.Boolean,
  problem: Schema.NullOr(Schema.String),
})

export const PanelMessage = UiSchema.TaggedEnum({
  ClickedCopy: {},
  ClickedPick: {},
  ClickedRecopy: {},
  ClickedDownload: {},
  ClickedShortcuts: {},

  Restored: {
    clip: Schema.NullOr(Preview),
    shortcut: Schema.String,
    problem: Schema.NullOr(Schema.String),
  },
  Copied: { clip: Preview, saved: Schema.Boolean },
  Recopied: {},
  Downloaded: {},
  StartedPicker: {},
  OpenedShortcuts: {},
  ShowShortcutHelp: {},
  Failed: { reason: Schema.String },
  ExpiredConfirmation: {},
})

export const restoreWarning = "Couldn’t load the last clip. Copy a new one to replace it."

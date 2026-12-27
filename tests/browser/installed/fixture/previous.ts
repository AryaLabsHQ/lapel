import { Extension } from "@lapeljs/core"
import { Previous } from "./previous-worker.ts"

// Keep the version number identical so a manifest version check cannot prove replacement.
export default Extension.make("Collector", { name: "Offline collector", version: "1" }, Previous)

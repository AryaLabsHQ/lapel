import { Extension } from "@lapeljs/core"
import { Panel } from "./popup.ts"

export default Extension.make("Notebook", { name: "Notebook", version: "1" }, Panel)

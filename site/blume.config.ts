import { defineConfig } from "blume"
import { orama } from "blume/search"
import { filesystem } from "blume/sources"
import { description, origin, software, tagline } from "./identity.ts"

export default defineConfig({
  title: software.name,
  description,
  deployment: { site: origin },
  logo: { image: "/lapel.svg", text: "Lapel", href: "/" },
  content: { sources: [filesystem({ root: "content" })] },
  navigation: {
    tabs: [
      { label: "Docs", path: "/docs" },
      { label: "API", path: "/api" },
      { label: "CLI", path: "/cli" },
    ],
  },
  agents: {
    llmsTxt: {
      details:
        "Use /api.json for the API catalog, including signatures, permission requirements and test helpers.",
    },
  },
  search: orama(),
  theme: {
    accent: { light: "#03628a", dark: "#64dbfa" },
    fonts: { body: "geist", display: "geist", mono: "geist-mono" },
    mode: "system",
    radius: "sm",
  },
  seo: {
    og: { titles: { "/": tagline } },
    software,
  },
})

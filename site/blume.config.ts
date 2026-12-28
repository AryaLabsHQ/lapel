import { defineConfig } from "blume"
import { orama } from "blume/search"
import { filesystem } from "blume/sources"

export default defineConfig({
  title: "Lapel",
  description:
    "Build and test browser extensions for Chrome, Firefox and Safari with Bun and Effect.",
  deployment: { site: "https://lapel.arya.sh" },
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
    og: { titles: { "/": "Build browser extensions with Bun and Effect" } },
    software: {
      name: "Lapel",
      applicationCategory: "DeveloperApplication",
      license: "MIT",
      sameAs: ["https://www.npmjs.com/package/@lapeljs/core"],
    },
  },
})

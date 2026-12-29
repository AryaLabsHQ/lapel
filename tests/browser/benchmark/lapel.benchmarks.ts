import { Benchmark } from "@lapeljs/core/testing"
import { Editor, Outline, Panel } from "./resources.ts"

const paragraphs = Array.from({ length: 240 }, (_, index) => `Paragraph ${index + 1}`)

export default Benchmark.make({
  scenarios: [
    Benchmark.newTab("LongNote", Editor, {
      storage: { local: { paragraphs } },
      milestones: { shell: [{ selector: "h1", text: "Notes" }] },
      ready: [
        { selector: "#editor", editable: true, focused: true },
        { selector: "#editor > p", atLeast: 240 },
      ],
      budget: { startup: { gzip: 200_000 } },
    }),
    Benchmark.popup("CopyPage", Panel, {
      page: { html: "<h1>Article</h1>" },
      ready: [{ selector: "button", text: "Copy", enabled: true }],
    }),
    Benchmark.content("ArticleOutline", Outline, {
      page: { url: "https://article.fixture.test/long", html: "<h2>One</h2><h2>Two</h2>" },
      ready: [{ selector: "li", within: "article-outline", atLeast: 2 }],
    }),
  ],
  regression: { startup: 5 },
})

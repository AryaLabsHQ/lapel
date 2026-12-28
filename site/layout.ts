import { encodeText, render } from "./guides.ts"
import type { Page } from "./reference.ts"

const tagline = "Build browser extensions with Effect."

export function layout(title: string, body: string, current = "/") {
  const links = { "/docs/": "Guides", "/api/": "API", "/cli/": "CLI", "/docs/agent/": "For agents" }
  const selected = Object.keys(links)
    .reverse()
    .find((path) => current.startsWith(path))
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="${encodeText(title)} · Lapel documentation for desktop Chrome, Firefox and Safari with Bun and Effect.">
<title>${encodeText(title)} · Lapel</title>
<link rel="stylesheet" href="/style.css">
<link rel="icon" href="/lapel.svg">
<link rel="alternate" type="text/plain" href="/llms.txt" title="Lapel documentation index">
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header><div class="wrap">
<a class="brand" href="/"><img width="30" height="30" src="/lapel.svg" alt="">Lapel</a>
<nav aria-label="Main">${Object.entries(links)
    .map(
      ([path, label]) =>
        `<a href="${path}"${selected === path ? ' aria-current="location"' : ""}>${label}</a>`,
    )
    .join("")}</nav>
</div></header>
${body}
<footer class="wrap"><a href="/">Lapel</a><a href="/docs/capabilities/">Browser support</a>
<a href="/llms.txt">llms.txt</a><a href="/llms-full.txt">Full text</a></footer>
</body></html>`
}

export function guideIndex(guides: Page[]): Page {
  const content = [
    "# Guides",
    "Start with a shortcut or build a popup that talks to a service worker. Choose a guide below, or look up a [command](/cli/) or [TypeScript API](/api/).",
  ]
  for (const [section, pages] of Map.groupBy(guides, (page) => page.section)) {
    content.push(
      `## ${section}`,
      pages.map(({ title, path }) => `- [${title}](${path})`).join("\n"),
    )
  }
  return { title: "Guides", path: "/docs/", section: "Guides", markdown: content.join("\n\n") }
}

export const rawPath = (path: string) => `${path.slice(0, -1)}.md`

export function article(page: Page, pages: Page[]) {
  const { body, headings } = render(page)
  const navTitle = (title: string) => encodeText(title).replaceAll(/[/.]/g, "$&<wbr>")
  const sidebar = Array.from(
    Map.groupBy(
      pages.filter((item) => item.path !== "/docs/"),
      (entry) => entry.section,
    ),
    ([section, items]) =>
      `<h2>${encodeText(section)}</h2>` +
      items
        .map(
          ({ path, title }) =>
            `<a href="${path}"${page.path === path ? ' aria-current="page"' : ""}>${navTitle(title)}</a>`,
        )
        .join(""),
  ).join("")
  const outline = headings
    .map(({ title, id }) => `<a href="#${encodeText(id)}">${navTitle(title)}</a>`)
    .join("")
  const next = pages[pages.indexOf(page) + 1]
  return layout(
    page.title,
    `
  <div class="wrap reader">
    <nav class="chapters" aria-label="Documentation">${sidebar}</nav>
    <main id="main" tabindex="-1">
      <div class="meta"><a href="/docs/">All guides</a><a href="${rawPath(page.path)}">Markdown</a></div>
      <article>${body}</article>
      ${next ? `<a class="next" href="${next.path}">Next <span>${encodeText(next.title)} →</span></a>` : ""}
    </main>
    ${outline ? `<nav class="outline" aria-label="On this page"><h2>On this page</h2>${outline}</nav>` : ""}
  </div>`,
    page.path,
  )
}

export function home() {
  return layout(
    tagline,
    `
  <main id="main" tabindex="-1" class="wrap">
    <section class="hero">
      <div>
        <h1>Build browser extensions <span>with Effect.</span></h1>
        <p>Define typed actions in TypeScript. Lapel builds the manifest and scripts for Chrome, Firefox and Safari, then helps you test the packaged extension.</p>
        <div class="actions"><a class="primary" href="/docs/starters/">Get started</a><a href="#tempo">Try Tempo ↓</a></div>
      </div>
      <figure>
        <img width="324" height="285" src="/tempo-popup.png" alt="Tempo in Chrome with 300 words per minute selected and a three-minute estimate for 900 words.">
        <figcaption>Tempo · Chrome popup</figcaption>
      </figure>
    </section>
    <section id="tempo" class="example">
      <h2>From a missing label to a verified ZIP</h2>
      <p>Tempo saves your reading speed in a Chrome worker. An overlay uses it to estimate how long an article will take. Here’s how we found a bug that left the article without an estimate.</p>
      <div class="step">
        <div><h3>Start with Tempo</h3>
        <p>Use Bun 1.5.0 and a local Docker engine. From the Lapel checkout, install dependencies and generate the <a href="/docs/starters/">complete starter</a>. The current starter includes the fix.</p></div>
        <pre><code>bun install --frozen-lockfile
bun lapel create ../tempo --template complete
cd ../tempo
bun install
bun lapel doctor --json</code></pre>
      </div>
      <div class="step">
        <div><h3>Find the missing estimate</h3>
        <p>Our first <a href="/docs/offline/">offline run</a> installed the ZIP and confirmed the Reader script ran. The next step couldn’t find the label. The <a href="/docs/diagnostics/">failure report</a> pointed to the exact check in the test file.</p></div>
        <pre><code>{
  "category": "missing",
  "file": "lapel.tests.ts",
  "line": 23,
  "step": "page.control",
  "stepIndex": 4,
  "control": "expectText"
}</code></pre>
      </div>
      <div class="step">
        <div><h3>Rerun just the Reader test</h3>
        <p>The overlay tried to register a custom element in a Chrome isolated world. Switching to a native button in Effect UI let the estimate appear. Run the focused test and look for a change from two minutes to one after <strong>Recalculate</strong>.</p>
        <pre><code>bun lapel test --id Reader --layer browser --offline --json</code></pre></div>
        <img loading="lazy" width="820" height="520" src="/tempo-essay.png" alt="The Tempo overlay shows a two-minute estimate and a Recalculate button over the test article.">
      </div>
      <div class="step">
        <div><h3>Check the full package</h3>
        <p>Run <a href="/docs/verification/#check-the-package">clean verification</a>, then save a copy of the ZIP. Check for a passed result and compare your ZIP’s full SHA-256 with <code>artifact.sha256</code> in your report.</p></div>
        <div><pre><code>bun lapel verify --offline --json
bun lapel zip
shasum -a 256 dist-*.zip</code></pre>
        <p>On Chrome 161.0.8219.4, both <code>ReadEssay</code> and <code>ChangePace</code> passed. Our development build had this digest. Yours can differ.</p>
        <code>22203c6416a05e64725d1c982a5f0761af3df8be73561a9c47fba98dc4eb3ff2</code></div>
      </div>
    </section>
  </main>`,
  )
}

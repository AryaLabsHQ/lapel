import "@ui-sdk/web/button"
import type { Clip } from "../Clip.ts"
import "./theme.css"

export type State = {
  clip: Clip | null
  busy: "load" | "convert" | "pick" | "recopy" | null
  feedback: { kind: "error" | "success" | "warning"; message: string } | null
  shortcut: string
}

type Actions = {
  convert(): void
  pick(): void
  recopy(): void
  download(): void
  shortcuts(): void
}

const pending = {
  load: "Loading the last clip…",
  convert: "Copying the page…",
  pick: "Opening the element picker…",
  recopy: "Copying Markdown…",
}

function sourceName(url: string) {
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

function counts(markdown: string) {
  const characters = markdown.length
  const words = markdown.match(/\S+/g)?.length ?? 0
  const tokens = Math.ceil(characters / 4)
  const count = (n: number, label: string) => `${n.toLocaleString()} ${label}${n === 1 ? "" : "s"}`
  return `${count(words, "word")} · ${count(characters, "char")} · ≈${count(tokens, "token")}`
}

export function mount(root: HTMLElement, actions: Actions) {
  if (root.tagName !== "MAIN") root.setAttribute("role", "main")
  root.innerHTML = `
    <div class="masthead">
      <h1>
        <svg width="32" height="26" viewBox="0 0 32 26" aria-hidden="true">
          <path fill="currentColor" d="M1 22V4h5l5 8 5-8h5v18h-5V12l-5 7-5-7v10zM25 4h4v12h3l-5 6-5-6h3z"/>
        </svg>
        Markdown It
      </h1>
      <ui-button id="shortcuts">
        <button title="Configure shortcut">
          <kbd></kbd>
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="M3 17l1-4L14 3a2.1 2.1 0 0 1 3 3L7 16zM12 5l3 3"/>
          </svg>
        </button>
      </ui-button>
    </div>
    <div class="actions">
      <ui-button id="convert" focusable-when-disabled>
        <button>
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="M11 2H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-6-6v6h6M7 11h6M7 14h4"/>
          </svg>
          Copy page
        </button>
      </ui-button>
      <ui-button id="pick" focusable-when-disabled>
        <button>
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="M3 7V3h4M13 3h4v4M3 13v4h4M8 8l3 10 2-5 5-2zM13 13l5 5"/>
          </svg>
          Pick element
        </button>
      </ui-button>
    </div>
    <div role="status" aria-atomic="true"></div>
    <section class="clip" hidden aria-label="Last clip">
      <h2 dir="auto"></h2>
      <div class="source"><bdi></bdi><time></time></div>
      <pre tabindex="0" role="region" aria-label="Markdown preview"></pre>
      <footer>
        <span class="counts" title="Token estimate based on four characters per token"></span>
        <div class="tools">
          <ui-button id="recopy" focusable-when-disabled>
            <button>
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <rect x="7" y="7" width="10" height="11" rx="2"/>
                <path d="M4 13a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2"/>
              </svg>
              Copy again
            </button>
          </ui-button>
          <ui-button id="download" focusable-when-disabled>
            <button>
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M10 2v10m-4-4 4 4 4-4M3 13v4h14v-4"/>
              </svg>
              Download
            </button>
          </ui-button>
        </div>
      </footer>
    </section>
    <section class="empty">
      <svg viewBox="0 0 80 76" width="80" height="76" aria-hidden="true">
        <g transform="rotate(-10 40 38)">
          <rect x="14" y="8" width="45" height="56" rx="4"/>
          <path d="M22 19h29M22 27h14"/>
        </g>
        <g transform="rotate(6 40 38)">
          <rect x="21" y="11" width="45" height="56" rx="4"/>
          <path d="M34 22l-2 13m8-13-2 13m-8-9h12m-13 5h12M30 44h27m-27 7h27m-27 7h16"/>
        </g>
      </svg>
      <h2>Nothing clipped yet</h2>
      <p>Copy a page or pick an element to see its Markdown here.</p>
    </section>`

  function find(selector: string) {
    const element = root.querySelector<HTMLElement>(selector)
    if (!element) throw new Error(`Missing popup element ${selector}`)
    return element
  }

  const listeners = new AbortController()
  const buttons = Object.entries(actions).map(([id, action]) => {
    const button = find(`#${id}`)
    button.addEventListener("action", action, { signal: listeners.signal })
    return button
  })
  const clipView = find(".clip")
  const empty = find(".empty")
  const status = find('[role="status"]')
  const preview = find("pre")
  const shortcut = find("kbd")
  const configure = find("#shortcuts button")
  let previous: Clip | null = null

  function render({ clip, busy, feedback, shortcut: keys }: State) {
    shortcut.textContent = keys || "Configure shortcut"
    configure.setAttribute("aria-label", `Configure shortcut ${keys}`.trim())
    for (const button of buttons) {
      button.toggleAttribute("disabled", busy !== null && button.id !== "shortcuts")
    }
    status.dataset.kind = busy ? "busy" : (feedback?.kind ?? "hint")
    status.textContent = busy
      ? pending[busy]
      : (feedback?.message ?? "Right-click selected text to copy it as Markdown.")
    clipView.hidden = !clip
    empty.hidden = !!clip || busy === "load"
    if (clip && clip !== previous) {
      const title = find(".clip h2")
      title.title = clip.title || "Untitled page"
      title.textContent = title.title
      const source = find("bdi")
      source.textContent = sourceName(clip.url)
      source.title = clip.url
      const captured = new Date(clip.capturedAt)
      const time = find("time")
      time.setAttribute("datetime", captured.toISOString())
      time.textContent = captured.toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      })
      preview.textContent = clip.markdown
      preview.scrollTop = 0
      find(".counts").textContent = counts(clip.markdown)
    }
    previous = clip
  }

  return {
    render,
    dispose() {
      listeners.abort()
      root.replaceChildren()
    },
  }
}

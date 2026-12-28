# Lapel documentation

Run from the repository root with Bun 1.5.0. Install dependencies once with `bun install --frozen-lockfile`. Building and testing the site then work offline.

```sh
bun run docs:build
bun test site
python3 -m http.server 4173 --bind 127.0.0.1 --directory site/dist
```

Open [the local preview](http://127.0.0.1:4173/). Serve `site/dist` at the origin root with directory indexes enabled. The generated pages use local images and CSS, system fonts and ordinary links. There is no browser JavaScript. The build writes into the ignored output directory and leaves older files in place. Start with an empty output directory when checking a removed or renamed page.

## Edit the site

- Add a Markdown file under `docs/` with a level-one title. New pages appear under **More guides** until assigned to a chapter in [guides.ts](guides.ts). Use relative links between guides. The build checks generated links, assets, anchors and checkout references. HTML presents private source files as local paths. It never copies their contents into the site.
- [reference.ts](reference.ts) reads the same catalog as `bun lapel api --json` and asks the workspace CLI for its command and flag help. Update those sources when a signature, example or command changes.
- [layout.ts](layout.ts) contains the landing page and shared navigation. Keep the Tempo example tied to one run. From a new complete starter, run `bun lapel verify --offline --artifacts .lapel/site --capture-failures --json` with a fresh artifact directory. Review the synthetic popup and essay captures, compare their hashes with the receipt, and update both images, browser version and archive digest together. The sample records a development build, so later builds can have different digests.

## Read from an agent

Start at `/llms.txt` for links to the guides and references in Markdown. Use `/llms-full.txt` for the combined text and `/api.json` for the versioned symbol catalog. The guide Markdown is the original checkout text. Its relative source references assume a checkout.

# dsh-paper-reader

[![npm version](https://img.shields.io/npm/v/@ggboy123/dsh-paper-reader)](https://www.npmjs.com/package/@ggboy123/dsh-paper-reader)
[![npm downloads](https://img.shields.io/npm/dm/@ggboy123/dsh-paper-reader)](https://www.npmjs.com/package/@ggboy123/dsh-paper-reader)
[![license](https://img.shields.io/github/license/GGboya/dsh-paper-reader)](https://github.com/GGboya/dsh-paper-reader/blob/main/LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/GGboya/dsh-paper-reader?style=social)](https://github.com/GGboya/dsh-paper-reader/stargazers)

**中文**: [README.md](README.md)

A [DeepSeek Harness (dsh)](https://github.com/deepseek-ai/deepseek-harness) plugin: a **paper reading workbench** — paper library + PDF reader + AI companion. Follow page citations in the language you are reading. Current version: **v1.18.0**.

> 💬 **QQ group: 1127244508** — questions, feature requests, and bug reports are all welcome.

## Why

1. **A growing paper library gets messy fast.** Organize papers into topics and subtopics, with each paper's PDF, translations, notes, and study progress kept together. Rename, move, or delete papers from one place, and restore deleted ones from the trash in the sidebar.
2. **Translation should not interrupt reading.** No copying paragraphs into another app: Chinese is generated directly on the original PDF layout — Chinese-only, bilingual, split-view, and selection translation, formulas included.
3. **AI answers need verifiable evidence.** In dsh paper mode, even plain references such as “page 10” become links when searches in that turn returned the page and covered only the current paper. Hover for a preview in your reading language, or click to check the passage in the PDF. If the passage is uncertain, the reader opens the cited page. Checking citations keeps your previous reading position.

![Current demo: library management → select to ask (selection translation / notes) → page citations → highlighted source → Chinese view](docs/demo.gif)

![Default: official sidebar untouched, just one extra toggle](https://raw.githubusercontent.com/GGboya/dsh-paper-reader/main/docs/screenshot-default.png)

![Reading mode: paper library + PDF reader + native chat](https://raw.githubusercontent.com/GGboya/dsh-paper-reader/main/docs/screenshot-reading.png)

## Highlights

- 🔌 **Zero-config, non-intrusive**: works right after install — translation follows the current Harness model and account authorization, no API keys to copy; the official UI is untouched, just one extra toggle in the sidebar
- 🔒 **Local-first**: PDFs, translations, notes, and study records are plain files inside each paper's folder — copy the `data/` directory and they all come along; with no optional endpoint configured, the plugin sends no requests to any external service (chat history and endpoint settings live on the dsh side and do not follow the folder)
- ➕ **Optional add-ons, off by default**: MinerU parsing makes scanned PDFs readable and formulas **Click to cite a formula** and searchable; an embeddings endpoint lets plain-language queries hit jargon passages — not a single request until you configure them
- ⚡ **Smooth on long papers**: only pages near the viewport are painted; original ↔ Chinese switching reloads nothing; reopening a paper re-uploads nothing
- 📖 **Reading progress at a glance**: a compact percentage beside each paper title in the sidebar (current page / total pages), with no extra row height or redundant popups; distinct unread, in-progress, and last-page states
- 🗂️ **Translation version control**: the current translation stays readable while you retranslate with another model, with persistent toolbar progress; successful versions switch automatically and are all kept for preview, rollback, or manual deletion
- 🤖 **Optional tutor mode**: the AI makes a step-by-step plan; you read the original and answer, and it advances you only after you demonstrate understanding — progress accumulates across sessions
- 🌙 **PDF dark mode**: follows the dsh theme with four strength presets (whole-page inversion, so photos desaturate and shift — a known cost, one click to turn off)
- 🖍️ **Selection highlights**: select text and click a color dot to highlight it (yellow / green / blue / pink, optional comment), in the original, Chinese and bilingual views alike; listed together with notes in one window, as plain files next to the paper that travel with it
- 💾 **Configurable storage directory**: the library defaults to the system drive; move it to another disk under Settings → Paper Reader → Storage directory — effective on save, existing papers can come along (the old directory is not deleted automatically)
- **Find papers and focus on reading**  Filter by title, topic and reading progress. Open the outline and bookmarks in the upper left and return to your place after following a citation. Expand the reader across the workspace, dock notes on the right or export notes and highlights to Markdown.
- 📥 **Import from Zotero**: collections map to topics, items map to papers and are named by title; import mode is selectable — **Reference only (default, no PDF copy) / Copy on first use / Copy on import** — read-only for Zotero (requires Zotero running with its local API enabled)

> Prerequisites, costs, and known limits of every feature live in [docs/features_EN.md](docs/features_EN.md); read the relevant section before configuring MinerU, embeddings, or translation endpoints.

## Install

### Everyday users: official desktop app (recommended)

**Two steps**: install the official DeepSeek desktop app → add the plugin inside it.

1. Install [the official DeepSeek desktop app](https://www.deepseek.com/download/) (the DeepSeek Harness desktop) and sign in
2. Sidebar → **Plugins** → **Add plugin**, enter `@ggboy123/dsh-paper-reader@latest`, open the plugin's detail page and flip the **Enable** switch, then **restart the app**

Done. Click "📚 Paper Reading" at the bottom of the sidebar, upload a PDF, and start reading.

![Install and use the paper-reading plugin on the official desktop app](https://raw.githubusercontent.com/GGboya/dsh-paper-reader/main/docs/desktop-official-use.gif)

> Supports dsh 0.2.x from 0.2.0-rc.2 onward, and dsh 0.3.x from 0.3.0-rc.1 onward; dsh 0.1.5 is no longer supported.

<details>
<summary><b>Installation pitfalls (all hit in real testing)</b></summary>

- **After upgrading, the enable switch resets to off**: flip **Enable** again and restart. The symptom is misleading — the library tree is still there but clicking papers does nothing
- **Always add with `@latest`**: a bare add on an already-installed plugin is a no-op
- If pnpm's `minimumReleaseAge` policy blocks the new package: wait out the window, or exempt this package (`minimum-release-age-exclude[]` in `~/.dsh/profiles/web/.npmrc`; on desktop, `minimumReleaseAgeExclude` in `~/.dsh/profiles/desktop/pnpm-workspace.yaml`)
- To browse a plugin marketplace inside the client, also install the community plugin [`dshmarket`](https://github.com/dsh-market/dsh-market); this plugin is listed there

</details>

### Developers: CLI dsh

```bash
dsh plugin --profile web add @ggboy123/dsh-paper-reader@latest   # same command upgrades; a bare add is a no-op
```

> Do NOT install via `github:GGboya/dsh-paper-reader` — dist is not committed, so a git install leaves the profile unable to start.

## Quick start

1. **Enter**: click "📚 Paper Reading" at the bottom of the sidebar (click again to restore)
2. **Add papers**: ＋ create a topic → ⬆ upload PDFs
3. **Read + ask**: ask directly or select text and click **提问**. Follow a page citation in the current view. Select text and click a color dot to highlight it. Each paper remembers where you stopped reading.
4. **Chinese version**: choose 中文 in the 视图 menu to generate a translation; configure a dedicated translation model under **Settings → Paper Reader → Translation → Translation model** only when needed
5. **Manage**: hover a row and open **⋯** to rename inline (Enter saves, Esc cancels), **drag a paper onto another topic** (or use ⋯ → Move to...), or delete (deleted papers go to the trash — the trash button at the top of the sidebar restores them or deletes them forever); 🕐 in the chat header shows history, ＋ starts a new chat

## Data & safety

- Everything is a local file: the library defaults to `~/.dsh-paper-reader/data` (if the system drive is tight on space, change it under **Settings → Paper Reader → Storage directory** — takes effect on save and can move existing papers; also configurable in the profile); the plugin's own endpoint credentials live in `$DSH_HOME/.dsh-paper-reader/` (mode 0600, masked in the UI)
- Deletion = **moved to trash** `data/.trash/` (with a manifest; the trash button at the top of the sidebar restores entries or deletes them forever); it handles every artifact of the paper: `<paper>.pdf`, `.txt`, `.pages.json`, `.transcript.json`, `.mineru.md`, `.mineru.json`, `.embeddings.json`, `.study.json`, `.notes.json`, `.highlights.json`, `.zotero.json` (Zotero import provenance), plus translation variants `<paper>-en.pdf` / `-zh.pdf` / `-dual.pdf` (including leftover `.tmp-*`); chat history is not deleted
- Papers with a running session or an in-flight translation are refused up front; path traversal is rejected and mid-way failures roll back

## Contributing

```bash
git clone https://github.com/GGboya/dsh-paper-reader
cd dsh-paper-reader && pnpm install && pnpm run build
dsh plugin --profile web add ./dsh-paper-reader   # run from the parent dir, or use an absolute path
dsh --profile web                                  # sidebar becomes the library tree
```

After changes, `pnpm run build` and restart the profile; `npm test` runs the full suite (CI on ubuntu / macOS / Windows). Architecture, test guards and dev conventions: see [AGENTS.md](AGENTS.md).

## Contributors

Thanks to everyone who has contributed:

<a href="https://github.com/GGboya/dsh-paper-reader/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=GGboya/dsh-paper-reader" alt="Contributor avatars" />
</a>

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=GGboya/dsh-paper-reader&type=Date)](https://star-history.com/#GGboya/dsh-paper-reader&Date)

## License

MIT

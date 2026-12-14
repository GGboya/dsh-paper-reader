<h1 align="center"><img src="icon.svg" width="46" height="46" align="absmiddle" alt=""> dsh Paper Reader</h1>

<p align="center">
  Read and discuss papers in <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a>.<br>
  <strong>Click the book icon to check a claim in the original PDF or its Chinese translation.</strong>
</p>

<p align="center">
  <a href="#install">Install</a> · <a href="docs/features_EN.md">User guide</a> · <a href="https://github.com/GGboya/dsh-paper-reader/releases">Release notes</a> · <a href="README.md">中文</a>
</p>

![MapReduce in the Chinese reader. Hover over the book to preview the 44% result, click to highlight the passage, then return to Figure 3.](docs/demo.gif)

<p align="center">
  <a href="docs/demo.mp4">12s video</a> · <a href="docs/screenshot-reading.png">Workspace</a> · <a href="docs/screenshot-default.png">Default view</a>
</p>

## Install

Current version **[v1.20.0](https://www.npmjs.com/package/@ggboy123/dsh-paper-reader)**. Supports dsh 0.2.x from 0.2.0-rc.2 and 0.3.x from 0.3.0-rc.1.

1. Sign in to the [DeepSeek desktop app](https://www.deepseek.com/download/), open **Plugins → Add plugin** in the sidebar and paste the package name.

   ```text
   @ggboy123/dsh-paper-reader@latest
   ```

2. Open the plugin details, turn on **Enable** and restart the app.
3. Click **Paper Reading** at the bottom of the sidebar. Create a topic and upload a PDF. Click the switch again to restore your workspace.

<details>
<summary><strong>CLI installation, upgrades and troubleshooting</strong></summary>

For the web profile, run the command below, restart the dsh service and refresh your browser.

```bash
dsh plugin --profile web add @ggboy123/dsh-paper-reader@latest
```

- Include `@latest` **when upgrading**. If the library is visible but papers do not open, check that the plugin is enabled and restart.
- If pnpm blocks a new release, check `minimumReleaseAge` and retry after the waiting period.
- Use the **scoped npm package** beginning with `@ggboy123/`. The Git repository omits the compiled `dist/` files required at startup.
- Browse other community plugins in [dshmarket](https://github.com/dsh-market/dsh-market).

</details>

## Try it with a paper

Download the MapReduce paper from [Google Research](https://research.google/pubs/mapreduce-simplified-data-processing-on-large-clusters/) and open it in your library. Ask in the regular chat or select a passage and click **提问** (Ask). No agent preset is required.

> How much longer did the sort take with backup tasks disabled? Cite the experimental results in the paper.

| Goal | Action |
| --- | --- |
| Preview a source | When the answer is complete, hover over the book icon or focus it with Tab. The preview shows the paper, page and relevant text. Press Esc to dismiss it. |
| Read the context | Click the book to open the passage in the PDF tab. Different quotations on the same page can lead to different highlights. |
| Check the translation | Choose **视图 → 中文** to read in Chinese. Previews and jumps stay in that view. Split view shows both languages. |
| Resume reading | After checking several citations, click the back arrow beside the page number to return to your starting point. |

The video replays a prior exchange locally and zooms in on the key steps. Follow the same path from Figure 3 on page 9 to Section 5.4 on page 10 to verify **1,283 seconds** and a **44% increase**.

> Check the experimental conditions and numbers yourself. A citation identifies a source, and the model can still choose the wrong one. The reader labels estimated matches in older translations. When it cannot verify a sentence, it opens the page or an approximate location.

## Reading and organizing papers

- **Find your place** with filters for title, topic and progress. You can **drag a paper onto another topic**. The reader remembers where you stopped in each paper. A compact percentage shows the current page divided by the total page count.
- **Import from Zotero** with collections mapped to topics. Reference PDFs in place by default, copy on first use or copy on import. Start Zotero and enable its local API. The plugin has read-only access.
- **Translate a selection or a full paper** using the current Harness model by default. Choose Chinese, bilingual or split view. Translation version history keeps all successful versions. The current copy stays readable until a new translation succeeds. Preview, switch back or delete older copies at any time.
- **Highlight selections** in the original, Chinese and bilingual views. Choose yellow, green, blue or pink and add a comment. Dock notes beside the PDF or export notes and highlights together as Markdown.
- **Focus on the paper** by expanding the reader. Navigate with the outline and bookmarks. Long PDFs render on demand. Dark mode can follow dsh and can be turned off for color-sensitive figures.

With MinerU enabled, you can search scanned pages and use **Click to cite a formula** to include LaTeX in a question. Embeddings enable semantic search. A guided reading preset offers step-by-step practice. See the [user guide](docs/features_EN.md) for setup, costs and limitations.

## Files and privacy

The default library is `~/.dsh-paper-reader/data`. Move it under **Settings → Paper Reader → Storage directory**. Saving takes effect immediately and preserves the original files. Use the **Trash button** at the top of the sidebar to restore papers or permanently delete them.

Questions and translations send relevant content to your chosen model. Third-party parsing and embedding services are off by default. Check whether the paper can be shared with those services before enabling them.

<details>
<summary><strong>Backups, migration and file inventory</strong></summary>

- **Back up the library** by copying its entire directory. Back up referenced Zotero originals separately. Reading positions and bookmarks stay on the current client. dsh manages chat history, and moving the library does not automatically attach past chats to its new location.
- **Each paper** can have `<paper>.pdf`, `.txt`, `.pages.json`, `.transcript.json`, `.mineru.md`, `.mineru.json`, `.embeddings.json`, `.study.json`, `.notes.json`, `.highlights.json`, `.zotero.json`, the translation variants `<paper>-en.pdf`, `-zh.pdf`, `-dual.pdf` and a `.translations/` directory. The exact files depend on the features used.
- **Deleting a paper** moves its files into `.trash/` and preserves chat history. Finish active sessions and translation jobs first.
- **Plugin endpoint credentials** are stored under `$DSH_HOME/.dsh-paper-reader/` with file permissions `0600`. The UI masks their values.

</details>

## Contribute

Report a problem in [GitHub Issues](https://github.com/GGboya/dsh-paper-reader/issues) or join QQ group **1127244508**.

<details>
<summary><strong>Local development and testing</strong></summary>

Use Node.js `^22.19.0 || >=24` and pnpm.

```bash
git clone https://github.com/GGboya/dsh-paper-reader
cd dsh-paper-reader
pnpm install
pnpm run build
dsh plugin --profile web add "$PWD"
dsh --profile web
```

Run `pnpm run build` after changes and restart the profile. Run `npm test` for the full suite. See [AGENTS.md](AGENTS.md) for the architecture, test conventions and release process.

</details>

Thanks to [everyone who contributed](https://github.com/GGboya/dsh-paper-reader/graphs/contributors). Released under the [MIT license](LICENSE).

[![Monthly npm downloads](https://img.shields.io/npm/dm/@ggboy123/dsh-paper-reader)](https://www.npmjs.com/package/@ggboy123/dsh-paper-reader)
[![CI](https://github.com/GGboya/dsh-paper-reader/actions/workflows/ci.yml/badge.svg)](https://github.com/GGboya/dsh-paper-reader/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/GGboya/dsh-paper-reader?style=social)](https://star-history.com/#GGboya/dsh-paper-reader&Date)

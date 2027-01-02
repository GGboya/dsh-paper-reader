<h1 align="center"><img src="icon.svg" width="46" height="46" align="absmiddle" alt=""> dsh Paper Reader</h1>

<p align="center">
  Organize papers by topic and ask questions as you read in <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a>.<br>
  <strong>Read an English PDF in Chinese, then follow citations in the language you’re reading.</strong>
</p>

<p align="center">
  <a href="#install">Install</a> · <a href="docs/features_EN.md">User guide</a> · <a href="https://github.com/GGboya/dsh-paper-reader/releases">Release notes</a> · <a href="README.md">中文</a>
</p>

![MapReduce walkthrough. Switch from English to Chinese in place, compare both texts, highlight a sentence, file a paper under a subtopic and follow a citation back to the translation.](docs/demo.gif)

<p align="center">
  <a href="docs/demo.mp4">26-second video</a> · <a href="docs/screenshot-reading.png">Workspace</a> · <a href="docs/screenshot-default.png">Default view</a>
</p>

## Zoom

Hold **Ctrl (or ⌘) and scroll** to zoom around the pointer from 10% to 300%. Ctrl+0 fits the page width. Ctrl+= and Ctrl+- change the zoom. The split-view sync switch controls both scrolling and zooming. Turn it off to enlarge the translation independently. The four dark presets retain your selected level and increase contrast for fine strokes.

## Ask with a screenshot

Click **Ask with a screenshot** in the toolbar. Drag a rectangle on one page of the original, translation, bilingual PDF or either split pane. Type a question and send it. Redraw to adjust the crop or press Esc to cancel. The preview and attachment reflect the PDF’s current color mode. DSH sends the image with your question to the conversation and model. The plugin saves no copy in the paper library or notes. Only select content you are willing to share with the model. Text questions remain available on hosts without image support.

## Proofread a translation

Select a region on the translated side with the screenshot tool. Enter “修复这里” to choose a repair in chat or “保留代码原样，翻译所有注释” to translate comments while preserving code. This requires the local PDF translation environment. The reader may expand the selection to a complete block and send relevant source text, translated text and previews to the model. Full-page retranslation requires separate confirmation and may incur charges.

Hold to compare, switch candidates or refine the preview in place. Accept publishes and activates a new version. Undo returns to the previous version. Older translations remain available in the version list. Reject discards the candidates. The original PDF stays intact.

## Install

Current version **[v1.26.0](https://www.npmjs.com/package/@ggboy123/dsh-paper-reader)**. Supports dsh 0.2.x from 0.2.0-rc.2, 0.3.x from 0.3.0-rc.1, and 0.4.x from 0.4.0-rc.1.

1. Sign in to the [DeepSeek desktop app](https://www.deepseek.com/download/), open **Plugins → Add plugin** in the sidebar and paste the package name.

   ```text
   @ggboy123/dsh-paper-reader@latest
   ```

2. Open the plugin details, turn on **Enable** and restart the app.
3. Click **Paper Reading** at the bottom of the sidebar. Use **Library → Add** to create a topic, upload a PDF or import from Zotero. Click the switch again to restore your workspace.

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

## Read in Chinese with the original layout

Open **… → 翻译设置** (Translation settings) in the reader or **Settings → Paper Reader → Translation** to set translation reasoning to Off (default), On, or Model default. The preference applies to subsequent PDF, selected-page, batch and text selection translations without changing Harness chat. Unsupported models may still reason. Only reported reasoning usage appears in task statistics.

Recognized Chinese translation batches use shorter instructions and reuse identical text with the same layout label within the batch. Optional cross-model reuse is off by default. It can mix translation styles by reusing identical requests indexed by this version in the same document. Explicit retranslation bypasses translation caches.

Choose **原文 ▾ → 翻译全文为中文** (Original → Translate the full paper into Chinese). Review the model and cost notice, then click **开始翻译** (Start translation). On first use, the plugin sets up BabelDOC and translates the PDF using the current Harness model by default. It keeps the original file, so you can switch back to check figure captions, formulas and terminology.

The plugin enables [experimental BabelDOC layout](docs/evidence/babeldoc/README.md) by default in compatible managed Windows x64 environments. It improves contents pages, headers, covers, glossaries and Chinese emphasis. Choose **新建翻译版本** (New translation version) to apply the new layout to a previously translated PDF. See [source and opt-out instructions](runtime/babeldoc-layout/README.md).

| Goal | How to do it |
| --- | --- |
| Look up a sentence | Select text in the original, the left split pane or the left half of a bilingual page, then click **翻译**. |
| Read the full paper | Choose **Chinese** to read a translated PDF that keeps columns and figures in place where possible. |
| Translate several papers | Open **Library → ⋯ → Batch translate & queue**, select untranslated papers, check the model and click **Add to queue**. After restarting DSH, return to the same library and click **Resume**. |
| Compare paragraphs | Once the translation is ready, use **Split view** for two synchronized panes. **Bilingual view** places both languages on one wide PDF page. |
| Translate selected pages | Open **原文 ▾ → 选页翻译** and enter physical PDF pages, e.g. `80-120, 150`. Fill skips translated pages. Other pages keep their existing translations or the original, preserving page numbers. |
| Repair a translation | **译文版本 → 版本重译** creates a new version and preserves the original and defaults to its recorded pages. Confirm whether to include untranslated pages each time. Retranslation calls the model again. Reflow uses only the local translation archive and stops if records are missing. Older versions without coverage require manual selection. Both output PDFs are required. |
| Try a different model | Click the current language in the toolbar and choose **新建翻译版本** (New translation version). Keep reading the current copy until the new one succeeds. Translation version history keeps all successful versions. Preview, switch back or delete inactive copies. |

**Highlight selections** in the original, Chinese and bilingual views. Use yellow, green, blue or pink. Click a quote in the notes list to return to the view and passage you marked. Dock the list beside the PDF or export notes, highlights and comments together as Markdown.

**Focus mode** expands the reader. Jump through the outline or page bookmarks, change the zoom or fit the page to the window width. Press Esc to exit. Long PDFs render on demand. Dark mode can follow dsh, and you can turn off PDF color inversion when checking figures.

## Organize papers by topic

- **Hide paper workspaces.** In the workspace sidebar, click **Hide** next to **Paper Reading** to hide all dedicated paper workspaces. Click **Show N** to restore them. Each paper keeps its own chat history.
- **File papers as you go.** Start with a reading queue and create nested topics such as Natural Language Processing → Long Context. You can **drag a paper onto another topic** to move its translations, notes and highlights with it. New uploads keep their chats when moved. Older path-based sessions stay linked to the original location. Use the Move to menu for an entire topic.
- **Pick up where you left off.** Filter by title, topic path or reading status. The reader remembers where you stopped in each paper. A compact percentage shows the current page divided by the total page count.
- **Ask the agent.** Uploading one PDF opens it when no paper is open. Batch uploads leave the reader where it is. Ask “Use the paper to generate BibTeX. Leave missing details blank.” The agent can check the first page. The new tools request DSH approval before changing records or sharing text notes. Highlights stay private.
- **More tools.** Open **…** in the reader toolbar to download the PDF, cite formulas or change translation settings.
- **Import from Zotero.** Start Zotero and enable its local API. Collections become topics. The plugin has read-only access. It references PDFs in place by default and can also copy them on first use or at import.

## Where did that 44% increase come from?

Ask “How do the authors build their argument?” for an overview. While reading, you can ask “Why do they do this here?” in the paper’s chat. The agent can look up the visible page in the original text. For a specific sentence, select it and click **提问** (Ask).

Open the [MapReduce paper](https://research.google/pubs/mapreduce-simplified-data-processing-on-large-clusters/) and ask in the chat on the right. No agent preset is required.

> How much longer did the sort take with backup tasks disabled? Cite the experimental results in the paper.

1. **Preview the source.** Once the answer is complete, hover over the book icon next to the figure or focus it with Tab. Even when the answer paraphrases the paper, you can preview the sentence or data row it cites. Press Esc to dismiss the preview.
2. **Read the evidence.** Click the book to see the passage highlighted in the PDF tab. Follow citations in Chinese when reading the translation or in English when reading the original. Different quotes on the same page can lead to different highlights.
3. **Resume reading.** Click the back arrow beside the page number to return from Section 5.4 on page 10 to Figure 3 on page 9.

To compare papers, select a passage and click **提问** (Ask). Switch the scope from the current paper to its topic, including subtopics. The reader lists papers it truncated or omitted to fit the context window.

> The demo uses an existing translation and a locally replayed exchange. It skips the translation wait. Models can omit citations or choose the wrong source. Older answers may identify only a passage. The reader labels excerpts and estimated matches in older translations and falls back to the page or approximate location when it cannot verify a sentence.

Enable MinerU to search scanned pages and use **Click to cite a formula** to include LaTeX in a question. Embeddings enable semantic search. A guided reading preset offers step-by-step practice. See the [user guide](docs/features_EN.md) for setup, costs and limitations.

## Files and privacy

The default library is `~/.dsh-paper-reader/data`. Move it under **Settings → Paper Reader → Storage directory → Change folder**. Saving takes effect immediately and preserves the original files. Use the **Trash button** under **Library → ⋯ More** to restore papers or permanently delete them.

Questions and translations send relevant content to your chosen model. Third-party parsing and embedding services are off by default. Check whether the paper can be shared with those services before enabling them.

<details>
<summary><strong>Backups, migration and file inventory</strong></summary>

- **Back up the library** by copying its entire directory. Back up referenced Zotero originals separately. Reading positions and bookmarks stay on the current client. dsh manages chat history, and moving the library does not automatically attach past chats to its new location.
- **Each paper** can have `<paper>.pdf`, `.txt`, `.pages.json`, `.transcript.json`, `.mineru.md`, `.mineru.json`, `.embeddings.json`, `.study.json`, `.notes.json`, `.highlights.json`, `.zotero.json`, `.paper.json`, `.attachment-<UUID>`, the translation variants `<paper>-en.pdf`, `-zh.pdf`, `-dual.pdf` and a `.translations/` directory. The exact files depend on the features used.
- **Deleting a paper** moves its files into `.trash/` and preserves chat history. Finish active sessions and translation jobs first.
- **Deleting a topic** leaves scripts, images and other extra files in their original folders by default. The sidebar hides those folders. Select the option to include other files to move the whole topic to Trash and restore it in one step.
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

## Contributors

Thank you to everyone who has helped improve the reader.

<a href="https://github.com/GGboya/dsh-paper-reader/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=GGboya/dsh-paper-reader" alt="Project contributors" />
</a>

## Star history

[![Star history chart](https://api.star-history.com/svg?repos=GGboya/dsh-paper-reader&type=Date)](https://star-history.com/#GGboya/dsh-paper-reader&Date)

Released under the [MIT license](LICENSE).

[![Monthly npm downloads](https://img.shields.io/npm/dm/@ggboy123/dsh-paper-reader)](https://www.npmjs.com/package/@ggboy123/dsh-paper-reader)
[![CI](https://github.com/GGboya/dsh-paper-reader/actions/workflows/ci.yml/badge.svg)](https://github.com/GGboya/dsh-paper-reader/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/GGboya/dsh-paper-reader?style=social)](https://star-history.com/#GGboya/dsh-paper-reader&Date)

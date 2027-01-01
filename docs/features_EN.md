# Feature details & configuration guide

The README lists only the core capabilities; prerequisites, costs, known limitations and configuration live here.（中文版本：[features.md](features.md)）

## Contents

- [Library search and reading tools](#library-search-and-reading-tools)
- [Guided reading & stage checks](#guided-reading--stage-checks)
- [MinerU parsing: scanned PDFs & click-to-cite formulas](#mineru-parsing-scanned-pdfs--click-to-cite-formulas)
- [Importing papers from Zotero](#importing-papers-from-zotero)
- [Embedding semantic search](#embedding-semantic-search)
- [Selection translation (formulas preserved)](#selection-translation-formulas-preserved)
- [Notes](#notes)
- [Highlights](#highlights)
- [Bilingual split view (two modes)](#bilingual-split-view-two-modes)
- [PDF dark mode](#pdf-dark-mode)
- [Per-paper folders (incl. old-library migration)](#per-paper-folders-incl-old-library-migration)
- [Storage directory: move the library to another disk](#storage-directory-move-the-library-to-another-disk)
- [Nested subtopics](#nested-subtopics)
- [Scoped asking](#scoped-asking)
- [Long-document performance & view switching](#long-document-performance--view-switching)
- [Library management details](#library-management-details)

## Zoom

Hold **Ctrl (or ⌘) and scroll** to zoom around the pointer from 10% to 300%. Ctrl+0 fits the page width. Ctrl+= and Ctrl+- change the zoom. The split-view sync switch controls both scrolling and zooming. Turn it off to enlarge the translation independently. The four dark presets retain your selected level and increase contrast for fine strokes.

## Ask with a screenshot

Click the dashed rectangle (**Ask with a screenshot**) in the toolbar. Drag a rectangle on one page of the original, translation, bilingual PDF or either split pane. Type a question and send it. Redraw to adjust the crop or press Esc to cancel. The preview and attachment reflect the PDF’s current color mode. DSH sends the image with your question to the conversation and model. The plugin saves no copy in the paper library or notes. Only select content you are willing to share with the model. Text questions remain available on hosts without image support.

## Library search and reading tools

- **Hide paper workspaces**  Expand the workspace sidebar and click **Hide** next to **Paper Reading**. This hides entire workspaces containing only paper chats, including current, running or pinned chats and archived drafts. The open PDF and conversation stay open. Regular workspaces, mixed workspaces and parent entries for nested workspaces remain visible. Click **Show N** to restore the list. The filter is off by default and your browser remembers your choice.
  Opening a paper still creates or resumes its own dsh session. The filter only changes the sidebar display. It never deletes or archives chats. Reopen a paper in the library to continue chatting, or use workspace search to find past chats. The filter relies on dsh's built-in workspace list markup and leaves unrecognized entries visible.
- **Opening a paper**  Uploading one PDF opens it when no paper is open. Batch uploads leave your current paper in place. The reader and chat load in parallel. The first split view appears once DSH mounts the tab. DSH remembers the column widths.
- **Find a paper**  Search titles and topic paths together. Each space-separated term must match. Search ignores case and full-width versus half-width characters. Press ↓ to focus the first visible paper or Enter to open a single result. Escape clears both filters and restores the original folder expansion state.
- **Filter by reading status**  Finished means the current page is the last page. Returning to an earlier page moves the paper back to In progress. Older resume-only records also count as In progress.
- **Find annotations**  Search note text, comments and quotes in the notes window. Filter by notes, highlights or highlight color. Hover over an entry or focus it with Tab to see the edit and delete icons. On touch screens the icons stay visible. Click the body of an unanchored note to edit it. Clear the filters from an empty result list or switch papers to reset them.
- **Selection toolbar**  Select text to copy it or use the nearby controls to highlight, translate, annotate or find it. Scroll or press Esc to dismiss the toolbar. Ask questions in the chat panel on the right. To quote a selection, click **提问** (Ask), enter a question and click **发送** (Send). The default scope is this paper. The control next to Send lets you include the whole topic and its subtopics. The reader remembers the choice per paper.
- **Focus on reading**  Use the corner-frame icon to expand the PDF across the workspace. The outline, page navigation, zoom, fit to width, notes, translation progress and cancel controls remain available. On Windows desktop the toolbar sits below the window title bar. Click the zoom percentage to set 10% to 300%. Press Esc or click the icon again to restore the layout. Sending a selection question also restores the chat.
- **Outline and bookmarks**  Open the top-left menu to jump to a chapter's page or browse page numbers if the PDF lacks a usable outline. You can also click internal links in the PDF contents. Translated and bilingual pages reuse the original links when page counts and layout match. Use Back to return. Page bookmarks stay in this browser and follow renames and moves. Original, Chinese and bilingual views have separate bookmarks. Split view uses the original. Translation revisions of the same kind share page numbers.
- **Ask about the page in view**  For questions like “Why use this method here?”, the agent is prompted to call `search_paper` with `:current`. This looks up the original text of the page visible when the tool runs, including a citation you have jumped to. An explicit selection or question takes priority. Whole-paper explanations follow the authors’ reasoning. If page numbers are unreliable, split panes scroll independently or multiple windows show different pages in the same chat, select the passage to ask about it.
- **Page privacy**  While the reader is visible and matches the chat, DSH keeps the library, paper, session and page identifiers in memory. Hiding the reader clears the position. It expires after 65 seconds without an update. Turning pages sends no text, selections, notes or highlights to the model. A tool call uses the existing transcription settings and provides matching passages to the model.
- **Check evidence in your reading language**  Ask directly in a paper chat. For a whole-paper explanation the default agent is prompted to start with a single `:overview` query in `search_paper`. It selects representative sentences from the local transcript using headings and wording, without calling embedding or reranking services. It flags ranges, comparisons and constraints for the model to check against the relevant sentences. An overview can miss details. The model can search for more evidence as needed. The target is 5–8 citations for an overview and fewer for a short answer. The actual count depends on the model.
- **Line-by-line checks**  When you explicitly request an audit, the agent is prompted to compare selected phrases with their citation numbers using `check_paper_citations`. This tool only reads the local transcript. It sends the matching lines back to the current model, which can add time and token usage. Matching a phrase cannot establish that a conclusion follows. Models may still omit or misattribute citations. The coaching preset is optional. A custom complete system prompt can override this guidance.
- **Citations follow the current view**  Stay in Chinese or check the original quote in the source PDF. Split and side-by-side views can highlight both passages. Zooming or switching views keeps a visible citation in sight. Once you scroll away, it stays out of the way. Click the text to clear the temporary highlight.
- **Chinese evidence**  Where translation records are available, the reader checks the paragraph against both PDFs for the selected version. Translations can merge or split sentences, so the highlight may cover the whole paragraph. Older translations can use page layout, numbers, technical terms or nearby sentences to estimate a match. For longer passages the reader can also compare indentation and the locations of several punctuation marks. It labels estimates and falls back to the page or approximate location when uncertain. Matching runs locally without a model call.
- **Sentences and captions**  Search can restore sentences cut by a chunk boundary on the same page. When a page number appears directly below a quotation, the reader checks that quotation against the cited page. Different citations on the same page can lead to different passages. The reader centers and temporarily highlights a unique match. Figure and table citations can lead to a caption or a sentence about the same subfigure. Images without a text layer may only support a page jump.
- **In-app page navigation**  In paper mode, once a dsh turn finishes, a small book icon beside a claim or quotation opens the passage in the PDF tab. Older page citations work too. Section names such as “Abstract” remain visible. Answers can still give page numbers when requested. Only passages or pages returned by `search_paper` for the current paper in that turn qualify. Mixed-paper searches, incomplete records, code and ordinary web links are left alone. When paper mode is off or you copy the original message, you may see 〔引文 N.M〕. N identifies the retrieved passage and M identifies a sentence, part of a long sentence or a table row within it. The reader also recognizes the shorter 〔N.M〕 form when it matches a passage and line returned in that turn. Legacy reader links for the current paper open in dsh too. If a whole-paper link has just one explicit page in the answer, it can jump there. Otherwise it keeps your place. The original messages stay unchanged.
- **Page-only references**  For the current paper, the reader locally checks figure or table numbers, direct quotes, numbers with common units, or two distinct matching phrases in the same paragraph of the answer. It can mark just the unique numbers when sentence boundaries are uncertain. Without a reliable match, it opens the cited page. An automatic page button indicates a search hit. Check the conditions and conclusion yourself.
- **Preview evidence**  Hover over the book icon or focus it with Tab to see the paper name, page number and excerpt. Press Esc to dismiss. The excerpt follows your reading language, with the original preferred in split and side-by-side views. Even for a paraphrase, the reader checks the cited sentence or data row for a unique match in the PDF. When it can verify the original but cannot locate the translation, the preview shows the original. Click the citation and choose **查看原文** to open it. Previews use no model calls and keep the page in place. The model can still choose the wrong source. Check the evidence and experimental conditions.
- **Older answers**  A 〔引文 N〕 marker identifies a passage. The reader uses number ranges, terms and wording from an already loaded translation to select a labeled excerpt within that passage. Adjacent citations are checked separately. Sometimes only the whole passage or page can be located. A single page citation in a table row can use numbers from that row.
- **Keep your reading position**  Follow several citations and use the back arrow once to return to your starting point. Small scrolls, switching languages or closing the paper during a check preserve the saved position. Turning a page, navigating elsewhere or scrolling about three quarters of a viewport in one direction resumes progress tracking.
- **Citations and storage**  Paper tools no longer send a local reader address to the model. Check before sharing old chats, as legacy links may contain the paper title and an excerpt. If page numbers are missing, try transcribing the paper again. When BabelDOC produces translation records, the plugin saves only the usable per-page paragraph pairs as plain text in the local version’s `alignment.json`. Deleting that version removes its index. Existing translations keep working without retranslation.
- **Return to your place**  After following a citation, outline entry, bookmark, search result, annotation or a typed page number, use the arrows next to the page number in the toolbar or Alt + Left/Right. Scrolling mode restores the offset within the page. Paged mode restores the page. Opening another paper clears jump history.
- **Dock and export**  The split-panel icon in Notes docks it on the right. Below 800 px (980 px in split view), it floats until the reader widens again. Download all saved notes and highlights for this paper as Markdown, including quotes, comments and links to anchored pages. Links use the current server, topic and paper name and open the original, Chinese or dual view where you annotated, without changing your saved preference. Links use the active translation and fall back to the original with a warning if it is unavailable. Check quotes and local addresses before sharing.
- **Reader toolbar**  Click the current language (initially **原文**, Original) to change views, review translation versions or translate again. Open **…** to download the PDF, cite formulas or change translation settings.
- **Settings**  Paper Reader opens on Library, which includes storage and Zotero. Reading contains dark mode and synchronized scrolling. Translation contains model settings. Text & search contains MinerU, embeddings, and reranking. Switching sections keeps unsaved input.

## Guided reading & stage checks

After the plugin is enabled and the app restarts, the `paper-reader` preset is registered with the plugin — **no separate agent install or copied configuration is needed**. It is only added as an optional dsh preset: new conversations opened from the paper library still use dsh's default agent, and the plugin never switches it for you. When you want stage checks, select “论文伴读” (Paper Reading Tutor) manually in the conversation's preset picker. Existing conversations are not rewritten.

- **Current-paper identity**. New uploads and imports automatically get a permanent ID. Sessions follow renames and moves within a library. Older papers keep their existing workspace until their records are updated.

- **Quick Q&A**: selection questions and isolated factual questions are answered directly with clickable citations; they do not complete steps in a learning plan.
- **Guided learning**: say “带我读”, “guide me through this paper”, “continue”, or “quiz me”. The AI reads the current study progress and creates a 3–6 step plan. Each step starts only with reading assignments and a few questions; you read the original and answer in your own words.
- **Earn the transition**: the AI checks the core ideas, key reasoning/evidence, and major misconceptions at the depth expected for the current step. For vague, copied, or incorrect answers it assigns targeted re-reading, asks follow-ups, and gives progressive hints. Until the current step passes, it does not assign or explain the next stage in the guided conversation. A fresh answer is still required after remediation; to skip a step, ask for a short test-out check instead.
- **Not a substitute reader**: no whole-paper/section summary or pre-explanation before your first genuine attempt. After all steps, a 3–5 question integrative quiz provides item-by-item feedback and exact re-reading links for weak points.

The study profile lives beside each paper as `<paper>.study.json`, storing the plan and quiz history; all conversations for the same paper share it. Stage passing is judged by the AI from your answers, not by an independent deterministic grader. This gate only controls **progression in the guided conversation** — it does not lock PDF navigation or search, and Quick Q&A remains available.

## MinerU parsing: scanned PDFs & click-to-cite formulas

By default text is extracted locally with pdf.js — **plain text-native PDFs need no configuration at all**. Two scenarios need MinerU:

- **Scanned PDFs** (old papers, book chapters, scanned handouts): no text layer, pdf.js can't read them; MinerU (OCR) can. The reader switches to view-only: Web and Electron desktop take the same path — pdf.js with pure-JS image decoding (no built-in browser PDF plugin, no wasm), paging/zoom work in both, and it says "Scanned file: view only" — text selection, notes, full-text search and translation are unavailable in that view; after MinerU transcription, search/Q&A works but the PDF stays view-only
- **Click to cite a formula**: formulas in PDFs are graphical garbage — unselectable and unsearchable. Once MinerU recovers them as LaTeX, **clicking a formula in the PDF puts its LaTeX into the ask bubble** (send it and the formula is cited with your question); formula queries like `QK^T` hit search; the **… → 公式引用** (Formula citations) panel lists every formula by page

To configure the MinerU parser, go to **Settings → Paper Reader → Text & search → PDF transcription**. Choose **MinerU · Local** or **MinerU · Cloud** to see the relevant fields.

| Option | Setup | For |
| --- | --- | --- |
| Cloud (easiest) | 1. Register at [mineru.net](https://mineru.net) 2. Create a token under "API Management" 3. In settings pick mode "Cloud", paste the token, "Test connection" → save. ~1 minute, free quota | Most people |
| Self-hosted (no signup) | Use your existing server or install `pip install -U "mineru>=4.1,<5"`, run `mineru-api --host 127.0.0.1 --port 8000` and select Local in settings | PDFs go to the configured server. Run it on your machine to keep them there. |

**Long cloud documents** The cloud service accepts up to 200 pages per file. For longer PDFs the plugin splits the original pages into real PDF chunks of at most 200 pages, uploads them in order, then merges text, Markdown and formula coordinates under the original page numbers. Each chunk counts separately toward cloud quota, and caches are written only after every chunk succeeds.

**Local compatibility**  Enter the server root URL, such as `http://127.0.0.1:8000`. The plugin detects legacy `/tasks`, the multipart API in 4.0.12, and [V1 Tasks](https://github.com/opendatalab/MinerU/blob/mineru-4.5.7-released/docs/en/usage/tasks.md) (the JSON API introduced in 4.1). A trailing `/v1` also works. Existing 3.x settings and caches still work. V1 uses your parse method and the server’s default tier. Backend and hybrid effort only apply to legacy servers. Flash may return only a formula image, which cannot be cited as LaTeX.

Enter the **Local API key** if authentication is enabled. V1 connection tests check access by querying a nonexistent task without uploading a paper. Re-enter the key if the scheme, host or port changes. Reverse proxies must return upload and download URLs on the same origin as the configured service.

Once configured: newly uploaded scanned PDFs go through MinerU automatically; text is transcribed as needed using the configured backend. To start manually use **当前语言 → 转录** (Current language → Transcribe), or use the Transcribe button on the scanned PDF banner. For papers with an older cache, open **… → 公式引用** and click "Re-parse with MinerU" (**old caches are not re-parsed automatically** — re-parse a paper explicitly if you want its formulas searchable).

> Notes: the cloud `pipeline` channel is verified end-to-end with a real token (19-page paper, 18/18 formulas identical to local output); `vlm`-series models are unverified. The token is stored 0600 and only ever shown masked. See [reader-ux-requirements.md](reader-ux-requirements.md) for troubleshooting.

## Read now and organize on request

Upload a PDF and start reading. There are no author fields, category choices or duplicate prompts to complete. Uploading or browsing does not contact a model. Sidebar search also matches known authors, years, venues and DOIs.

- **When writing**, ask “Check this paper’s authors and year and generate BibTeX. Leave missing fields blank.” The agent can use `get_paper_metadata` with `inspect` to read the first page and embedded title and author locally with PDF.js. This sends those clues to the current model. File names and PDF properties can be inaccurate. Inspection skips full transcription and OCR and leaves the library unchanged.
- **When organizing**, ask “Check these files for duplicates and just report the results” or “Add these papers to my lab meeting collection.” Duplicate checks only list candidates. Collections do not copy files. The agent can also create topics, move idle papers or append a note. The new tools request DSH approval before editing records or reading a paper’s text notes. `read_annotations` excludes highlights. Refresh the sidebar to see changes immediately.
- **For supplementary files**, use **⋯ → Add attachment**. Select an existing attachment by file name to download it. For a record without an original, click **Add PDF** to pick a file. The upload limit is 128 MB per attachment.

## Importing papers from Zotero

The plugin reads collections and items from **local Zotero**, turns collections into topics, and names papers by title. It references PDFs by default and can also copy them. **Library → Add → Import from Zotero** and **Settings → Paper Reader → Zotero library → Import from Zotero** open the same window. It shows the current import mode and lets you pick multiple collections, select all, refresh the list, or import only unfiled items. You can see the current stage and progress and expand the full lists of skipped and failed items. If the connection fails, the window offers troubleshooting steps and **Check again**.

**Prerequisites (both required)**:

1. Zotero desktop is running — the plugin reads its [local API](https://www.zotero.org/support/dev/web_api/v3/local_api) (`http://127.0.0.1:23119/api/`, read-only, unauthenticated, never leaves the machine);
2. Zotero → Settings → Advanced → enable "Allow other applications on this computer to communicate with Zotero". **When it is off the plugin names this step** instead of pretending the library is empty.

**Behavior and costs (honest)**:

- **Three import modes** (Settings → Paper Reader → Zotero library; default is Reference only):
  - **Reference only (default)**: no PDF copy; papers stay in Zotero and DSH reads them on demand, while translations, transcripts, notes and highlights are still saved in the library. When Zotero is closed the last resolved path is used; if it is stale you are asked to start Zotero to re-resolve.
  - **Copy on first use**: import creates only a reference; the PDF is copied into the library the first time you open the paper (or transcribe/translate it), then it is fully local.
  - **Copy on import**: the PDF is copied at import time and Zotero is not needed afterwards — most offline-safe, at the cost of double disk usage.
- **Zotero is never written**: files there are not modified or deleted. The library's security boundary (rejecting symlink escapes) also rules out a symlink, so Reference mode records the path and resolves it on demand instead.
- **Manage them like other papers**: you can rename, move, trash, and restore references and papers awaiting their first copy. These actions only affect records and files in the paper library.
- **Renamed by title**: the paper folder = the Zotero item title (illegal characters cleaned, overlong titles truncated), and the PDF is renamed to match; if the title cleans to empty it falls back to "first author - year".
- **Primary PDFs.** Standalone PDFs are supported. The plugin prefers the designated primary attachment and skips `-zh / -en / -dual` translation variants. Records without an original PDF are skipped by default. Attachment lookup failures appear in the report.
- **Optional details.** Include bibliographic records without PDFs and import notes as plain text. The original notes and primary PDF annotations are saved in a `Zotero.json` attachment. No highlight coordinates are inferred. Extra PDFs are copied. The selected import mode applies to the primary PDF. For offline use choose **Copy on import**.
- **Multiple collections.** In one import the first matching topic receives the paper. Known collection memberships are retained automatically. An existing paper with the same name in that topic is skipped and stays unchanged.
- **Provenance**: every imported paper gets `<paper>.zotero.json` (item key, version, DOI, title, creators, collections, attachment key) so its origin can be checked later.
- **One-way, no write-back**: retitling or moving items in Zotero does not sync automatically; re-importing skips folders that already exist in the library.
- **Personal library only**: group libraries are not supported. The plugin calls Zotero when you open or refresh the import window, start an import, or need to locate a referenced PDF again after its cached path stops working.

## Embedding semantic search

Point `search_paper` at an OpenAI-compatible `/embeddings` endpoint (Settings → Paper Reader → Text & search → expand **Semantic search**: URL / model / key — a real request is fired as a precheck before saving): semantically close passages that share **zero keywords** with your query still enter the candidate set — plain-language questions ("how is the learning rate scheduled") hit terminology passages, fused with keyword hits, never replacing them. Unconfigured (or half-configured) = off by default: not a single request is sent, and search behaves exactly as before.

> ⚠️ **Privacy notice**: once enabled, two kinds of text are sent to the endpoint you configure — ① the paper's chunk texts (body passages, for chunk vectors); ② the query text of every search (your input at each retrieval, for the query vector). The endpoint must be one you trust; if unconfigured, not a single request is sent.

Search now respects page boundaries in transcripts with a valid page index. If chunk boundaries change and embedding search is enabled, the next search sends the updated chunks to your configured endpoint to rebuild the cache.

Configure one of three ways (same priority as the translate endpoint): the settings panel (recommended) > profile YAML `config.embed` > the environment variable `DSH_EMBED_API_KEY` (key only). Vectors are cached in `<topic>/<paper>.embeddings.json` (vectors only — no plaintext key, no query text), invalidated automatically by endpoint/model/content hash — switching endpoint or model, or re-transcribing, triggers recomputation; chunks are submitted in `batchSize` batches (default 10, the strictest per-batch input cap among known endpoints — Alibaba Bailian text-embedding-v3/v4 allows 10 and qwen3.7-text-embedding allows 20; raise it via the "Batch size" field on the embedding card or profile YAML when your endpoint allows more) — any failed batch degrades the whole retrieval and writes nothing (when the failure looks like a batch-cap rejection, the degradation reason appends a hint to lower the batch size). The precheck before saving fires **one real batch at the effective batch size**, so a per-model input cap surfaces at save time instead of on the first search. If the endpoint is unreachable during a search, keyword results return as usual with the degradation reason noted — no silent failures.

> **Non-goals** (for later): local ONNX / transformers.js models, whole-library precomputation, vector databases — this round is API endpoints only.

## Selection translation (formulas preserved)

Select a passage in the original, the left split pane or the left half of a bilingual page and click **翻译** (Translate) on the selection toolbar. The **translation bubble** shows only the translation and any necessary notice. Re-select to retranslate; click outside or press Esc to dismiss.

That bubble has **no** "insert into chat" and **no** "copy" button, and the plugin **never** writes to your clipboard automatically. To ask about the passage, select it again and click **提问** (Ask).

**What happens to formulas** (the core of this feature):

- Formulas in the PDF text layer are **unreadable**: `$F_{\theta}$` often degrades to a bare `F` (the subscript is dropped entirely), `\sum` becomes `X`, fractions get flattened into one line, and delimiter pairs can even turn into control characters. Feeding that to a model guarantees wrong formulas in the translation.
- So: **each formula inside the selection is replaced by the LaTeX MinerU recognized**, and the model is explicitly told to **keep `$…$` verbatim** (no translation, no rewriting, no omissions, no added symbols). When the reply comes back, every formula token is **checked** to still be present, and the bubble tells you honestly if any went missing.
- Both kinds are covered: **display formulas** (located exactly with the MinerU `equation` block bbox) and **inline formulas embedded in prose** (e.g. `π(a|s)`, `Q(s,a)`, `x_t`). Inline formulas have **no bbox of their own** in MinerU's output (they live inside a text block), so the plugin recovers them by fuzzy-aligning the selection text against the MinerU block text.

**Prerequisites and costs (please read first)**:

| # | Prerequisite | What happens without it |
| --- | --- | --- |
| 1 | **The current Harness model by default**; optionally configure a translation-only endpoint under **Settings → Paper Reader → Translation → Translation model** or **… → 翻译设置** in the reader toolbar (shared with Chinese-PDF generation) | If the Harness model is unavailable, clicking "译" **opens the endpoint form automatically** and **retries this translation** after you save (no wasted click). A custom endpoint is rejected when any of its three required fields is incomplete |
| 2 | **Formula preservation requires the paper to have been parsed by MinerU** (a `<paper>.mineru.json` artifact) | **Falls back to plain translation**: prose is translated normally, but formulas are unreadable in the text layer, so the bubble honestly says "this paper was not parsed with MinerU: the translation may be inaccurate". **By design, not a defect** |
| 3 | An artifact exists but one passage could not be aligned | Only the alignable parts are restored; the bubble says "some formulas could not be restored" |
| 4 | A very short selection (fewer than 4 effective characters, e.g. the lone `F`) | No restoration (not enough signal); the bubble says "selection too short, formula not restored" |

**OpenCode Go endpoints**: the "OpenCode Go" provider preset (`https://opencode.ai/inference/go/openai/v1`) requires an OpenCode Console subscription and its API key; model names follow the console (the preset list is only an input suggestion). Go asks every inference request to carry a stable `x-opencode-session` ID, and for `opencode.ai` endpoints the plugin **sends it automatically** on all three LLM paths (selection translate, whole-paper Chinese version, and the pre-save connection test). Whole-paper and selection translation share one ID per paper, stable across restarts; the ID is derived from a random 0600 secret under `$DSH_HOME/.dsh-paper-reader/` and **contains neither the paper name nor the key**. Other endpoints are unaffected — not a single extra header.

**Known limitations (stated plainly, not glossed over)**:

- **No request has ever been sent to a real LLM endpoint**: all development verification used a fake upstream (to avoid spending money and to avoid using your key). "Does the model really keep formulas verbatim" is backed by two decidable assertions — a **byte-level prompt contract** and a **per-formula check on the reply** — but there is no end-to-end run against a real provider key.
- MinerU occasionally splits **one formula into two `$…$` fragments** (the first ending in `=`). In that shape only half a formula may be restored (e.g. `action $\hat{a}_t\sim\pi_\theta(\cdot\ |$`); the `$`-pairing check cannot catch it. Not observed in the local corpus; left for follow-up.
- A **literal `$`** inside the selection (a real dollar sign printed in the text) can, in an extreme shape, produce a false "N formulas were not preserved" note. Recorded; it does not affect the translation itself.
- The bilingual page translates selected source text. For formula recovery using bounding boxes, use the original view or the left split pane. Translation is hidden for translated text and selections spanning both halves.

## Notes

Select text and click **笔记** (Note) to start a draft with the quote and page number. Click **查找** (Find) to locate that passage in the document. Annotated passages are circled by a **dashed blue rounded box**; hover the **dashed border** (a ±5px ring around it) to read the note, click it to edit or delete — the interior of the box stays completely inert, so selecting text inside works as usual. The **Notes** button in the toolbar opens the notes window, which shares the find window's behaviour (draggable, edge-resizable, position remembered); the list is ordered by page and clicking an entry jumps back with a flash inside the box. The editor shows the quote and its source above your text. Press Ctrl+Enter (⌘+Enter on Mac) to save. To remove a note, click the trash icon at the top right of its entry and then **Confirm delete**. Notes taken in the Chinese column of the split view jump back correctly too, and so do notes taken in the Chinese / bilingual view: their box is drawn in the version they were made in (the list labels them), and clicking the entry switches to that version first.

**Where they live**: one `<paper>.notes.json` per paper, next to `.txt` / `.study.json`. Notes follow the paper file — they survive a browser change, and move with the library if you take it to another machine; they also move with the paper on rename/delete (deletion goes to the trash and is recoverable). The file is plain JSON, so you can back it up or migrate it by hand.

**Known limitations (stated plainly)**:

- Each plugin process queues writes per annotation file. If two windows edit the same entry, the stale edit is rejected and the text stays in the editor. Copy your draft and reopen the paper to reconcile edits. Avoid simultaneous edits across separate processes or devices.
- Anchors use character ranges in the page text layer. If the text changes, the dashed box may no longer match. The note remains available and its entry still opens the page.
- If the notes file cannot be read, contains invalid JSON or has invalid entries, the reader warns you, shows any readable entries and blocks writes to protect the original. Back up `<paper>.notes.json` before checking permissions or repairing it.

## Highlights

Select text in the paper to see four color dots on the left of the selection toolbar (yellow / green / blue / pink). Click a dot and the selection gets a band in that color — one click and it is saved. In the notes window (toolbar button), highlights and notes share one list (highlight entries carry a color dot and show the highlighted text or the comment); click an entry to jump to the passage. **Click a band** in the page to add a short comment, change its color, or delete it.

**Notes vs. highlights**: a highlight is a marker pen — "this sentence matters", with an optional comment. A note must have a body and is drawn as a blue dashed box around the passage.

**Where they live**: one `<paper>.highlights.json` per paper, next to the notes and study file, following the paper — they survive a browser change and move with the paper on rename/delete (deletion goes to the trash and is recoverable). They are stored in a **separate file** from notes: an older plugin version reading the notes file drops entries without a body as bad data, so mixing them in would lose every highlight on a downgrade.

**Known limitations (stated honestly)**:

- Highlights work in the original, Chinese and bilingual views. Like a note, a highlight is anchored as a character range of the page's text layer, and it remembers **which document it was made on**: the band only appears in that document — a highlight made in the Chinese view shows up when you read the Chinese version and is not drawn in the original (the texts do not correspond, so drawing it there would only put it on other words). The list labels such entries, and clicking one switches to that version before jumping; in split view, highlights made in the Chinese column are drawn only there.
- Before a band is drawn, the text at the stored offsets is checked against the highlighted words: after the PDF is replaced, the translation is regenerated or another translation version is selected, highlights whose text has changed are no longer drawn as bands (ones that still occur exactly once on the page follow the text), while the entry and comment stay in the list — better not drawn than drawn over other words. Scanned PDFs have no text layer and cannot be highlighted (no color dots appear).
- Highlights use the same queuing, conflict checks and protection as notes. Back up `<paper>.highlights.json` before repairing it.
- Highlights live only in the local file; the companion model does **not** read them automatically (they are not part of the conversation context).

## One-click Chinese: live progress & no more truncated paragraphs

**Progress bar (top bar, visible throughout generation)**: a slim bar plus stage text (e.g. "Translate Paragraphs · 76%", "Add Fonts (0/10) · 90%"), tracking babeldoc's overall progress. Engine preparation, dependency installation, and periods without structured events show the current stage and an indeterminate bar — it **does not disappear when `progress` is null**. Click the toolbar progress or **Current language → Translation versions** for details. Translations started **elsewhere** keep showing progress too (another session, or after refreshing the page, polling resumes automatically); the bar disappears on completion and the existing success/failure notice takes over.

**Translation version control (retranslating never overwrites the current version first)**:

- **Current language → New translation version** selects an endpoint and starts a candidate while the current version remains readable. Only a fully validated, published candidate automatically becomes current. Failure, cancellation, or an interrupted publish leaves the current version untouched and produces no usable version.
- **Current language → Translation versions** lists each successful version's model, creation time, artifacts, and size. **Preview** opens a version temporarily; **Set as current** is the only action that changes the default pointer. Successful versions switch automatically, and older versions remain available to switch back to. The current version cannot be deleted directly; deleting a historical version requires confirmation.
- **All successful versions are kept; nothing is cleaned automatically.** Repeated retranslation therefore uses more disk space — delete unwanted versions manually in the panel. The manifest records model, endpoint id, time, and artifact metadata, **never API keys, base URLs, or endpoint credentials**.
- Existing `<paper>-zh.pdf` / `-dual.pdf` files become `v1`, with “model not recorded” shown honestly when unknown. New mono/dual PDFs and `index.json` live in the paper's own `.translations/` (or the exact matching `.<paper>.translations/` for a legacy flat library), and follow rename, cross-topic move, trash, and restore.
- Plain babeldoc without structured events still shows stage/indeterminate progress, but no fabricated percentage.

**Long paragraphs are no longer truncated (driven by `runtime/babeldoc-driver.py`)**:

- babeldoc used to omit `max_tokens` when calling the LLM (many endpoints default to only 2k–4k, silently truncating long Chinese translations). The driver sizes it explicitly from the input (≈4 chars/token for Latin, ≈1.5 for CJK; budget ≈2.6× the input, capped at 32768).
- If still truncated (`finish_reason=length`): retry once at the full cap, then **split the input on newline/sentence boundaries, translate pieces separately, and join back**. If splitting would tear a rich-text placeholder (`<b12>…</b12>`, formula placeholders) in half, it **refuses to split**.
- Endpoints that reject `max_tokens` (or only accept `max_completion_tokens`): the parameter is dropped and the request resent. Endpoints that refuse disabling thinking: the field is removed and retried with `reasoning_effort=low`. Each fallback fires **at most once** and is logged; no infinite retries.
- **Honest degradation**: if no python is found next to babeldoc's venv (or the driver script is missing), it falls back to running plain babeldoc — stage/indeterminate progress remains but **no real percentage**, and single requests may still hit the endpoint's default cap (the old behavior). A failed in-driver patch install likewise falls back to vanilla babeldoc: translation still works, precise progress and length fixes are lost.
- During translation, full logs land in `<paper>.babeldoc.log` (under `.pdf2zh-tmp/` in the data dir) — debugging no longer depends on a 400-character tail.
- **Follow Harness or use a custom translation model**: by default the plugin calls the current model through Harness `agentDefaultModel + llm`, including account-based authorization. It never reads or copies the Harness key and never writes back to Harness model settings. Selection translation follows the selection at request start; a whole-PDF task pins its primary model at launch. Additional endpoints selected in the model pool may process subsequent paragraphs. For BabelDOC's OpenAI-completions requirement, the plugin opens a temporary loopback-only (`127.0.0.1`) endpoint with a random port and one-time token, closed as soon as the task ends.
- [Translation center screenshots and verification notes (Chinese)](evidence/translation-center/README.md)
- **Translation progress**. Hover over or focus **⋯ More** to check individual and batch jobs in this library. Blue indicates activity, orange a paused queue and red a recent failure. Green briefly signals completion. Waiting and layout prefetch are counted separately.
- **⋯ More → Batch translate & queue** opens the Documents tab. Search by name or filter by topic. Select all applies to visible matches. Selections persist across tabs. Check the model before adding documents.
- **Queue** shows active single and batch translations, model activity and next-volume layout progress. Drag a waiting item by its handle or focus it and use the arrow keys. Pause future jobs, remove an item or confirm clearing the waiting list from More. Closing the dialog keeps the queue running. Pause and resume apply to the current library. Switching libraries preserves waiting order. After restarting DSH, resume each library separately. Up to 1,000 batch results are stored locally. Confirm the model before retrying a failed job.
- **Long documents**. Open Settings → Paper Reader → Translation for volume size (50 pages by default), worker budget (4096 MiB), per-endpoint RPM and soft TPM. Changes apply to the next task. The volume size is capped at one page per 32 MiB. Each volume worker exits after completion. With psutil, sustained excess RSS stops that worker. This is not a global memory cap.
- **Layout prefetch** starts during paragraph translation if memory permits. The next volume takes priority. During the last volume or an unsplit document, the next local PDF in the queue can start layout analysis. Prefetch makes no model requests. Missing pages are processed during translation.
- **Resume** validates completed volumes and regenerates damaged ones. Changing the document, model or volume size can invalidate saved volumes. Supported BabelDOC 0.8.2 local ONNX runs can reuse matching layouts and completed requests. Parsing and typesetting still run for interrupted volumes. The idle timeout is 45 minutes without progress.
- **Local data**. Checkpoints under `$DSH_HOME/.dsh-paper-reader/checkpoints` may contain original content, translations and PDF volumes. Removing a paper leaves these files in place. Deleting this directory after all jobs exit frees space and discards the saved progress.
- **Rate limits** apply per endpoint in each worker and reset at volume boundaries. TPM estimates depend on reported usage. In-flight requests may exceed the soft limit.
- **Model pool** keeps the primary model fixed. Select up to five saved custom endpoints before starting or in the running document's model pool. Apply per-endpoint QPS and concurrency limits. Future requests may send content to selected providers and incur charges. Removing an endpoint lets assigned requests finish. Terminology can vary across models. Reselect additional endpoints on retry to reuse their results.
- **Multiple endpoints & model choice**: choose **Use a custom model** under **Settings → Paper Reader → Translation → Translation model** when a dedicated model is needed. Presets cover DeepSeek, OpenAI, Anthropic, Gemini, and Zhipu GLM, with official API-key links and automatic `/models` discovery after entering a key. A manual model field remains available under Advanced when discovery is unsupported. Saving performs one real completion precheck. The reader settings popover can also add, edit, and remove multiple provider/model/API-key combinations; a legacy single-endpoint config automatically becomes the first list item. Switching back to Follow keeps custom endpoints, and an explicit profile `translate` config still works as a deployment default. Custom keys are stored 0600 and only shown masked.
- **Whole-PDF translation options**: Advanced settings in both entry points contain only task-affecting controls: context per chunk (default 100000 tokens, with automatic splitting), output cap per request (default 32768; 0 uses the provider default), and request rate (default 16 QPS; lower it after HTTP 429). These values live in the plugin's own `translate.json`, survive provider switches, and apply to the next PDF task without changing an in-flight one. Saved-endpoint management is separate, endpoint URL is shown only for the Custom provider, and manual model input appears when automatic discovery fails.
- **Layout detection device (optional, CPU by default)**: babeldoc deliberately picks CPU-only providers for stability, so a GPU onnxruntime build alone changes nothing. In Settings → Paper Reader → Translation, the BabelDOC layout detection device is available for both Harness and custom models. Save it separately from model options. Choosing `GPU · DirectML` or `Auto` under layout detection device makes the driver script switch the layout ONNX session to that provider. **On Windows, choosing GPU just works**: the first translation auto-installs `onnxruntime-directml` into the translation engine venv (~40MB; same channel as the main install — uv official/mirror two-stage, falling back to self-bootstrapped pip with Chinese mirrors when uv is unavailable; DirectML works on NVIDIA/AMD/Intel). The plugin re-verifies that the provider actually appears after installing — an install failure shows an honest "running layout on CPU this time" notice and the translation proceeds; restarting retries automatically. `GPU · CUDA` is not auto-installed — `onnxruntime-gpu` needs system-level CUDA + cuDNN (2–3GB, hard to troubleshoot), so install it yourself; `Auto` uses an already-installed CUDA without installing DML. **Two known traps**: DML and the CPU build share a module name, so a later standalone `onnxruntime` upgrade silently restores the CPU files (re-check providers after reinstalling/upgrading); installation needs an idle venv — a translation holding DLL locks makes the install fail (honest fallback, retried next time). **Keep expectations straight**: babeldoc runs per-page inference (batch=1), so the GPU only speeds up the layout stage while LLM requests still dominate the run; measured numbers on an RTX 4060 Laptop are in `docs/evidence/gpu-layout-detection.md` (repo). macOS already uses CoreML upstream; no switch needed there.
- **Cancellable, visible failures**: the toolbar can cancel an in-flight translation and immediately allows retrying with another endpoint; stale callbacks cannot overwrite a newer task. Periodic quota exhaustion (for example 1310 / weekly or monthly caps) fails without pointless retries, with the reason and reset time kept visible in the toolbar; transient rate limits are still retried.

**Verification scope**: the behaviors above were verified against a local mock OpenAI endpoint with the real babeldoc 0.6.4 pipeline (event stream 0→100, input-dependent max_tokens, escalation retry after `length`, clean exit). No long-document regression against a real paid endpoint has been run.

## Find in document (Ctrl+F / the 🔍 top-bar button)

**How to use**: click 🔍 or press Ctrl+F; typing searches as you go (220 ms debounce, **no auto-jumping** — jumping is left to Enter / Shift+Enter / clicking a result). The window is draggable, resizable by its edges, and toggles compact↔full; its position and size are remembered locally.

**Scope & limits (stated honestly)**:

- The index is built from the **pdf.js text layer**, not the DOM — full-document search works in paged/split modes too (not just the visible page). **Scanned PDFs without a text layer cannot be searched**; the UI says so (transcribe/MinerU first).
- Normalization ignores whitespace, hyphens, soft hyphens, and case; words broken across lines by hyphenation (`dis-tributed`) still match. **No stemming/synonyms**: searching `distributing` will not match `distributed`.
- In-page highlights are word-level rectangles (`Range.getClientRects` converted to percentage boxes, zoom-stable) and pointer-transparent — select-to-ask keeps working. If geometry fails in an edge case, whole-line spans get a background tint as a fallback (rough, but never "found yet invisible").
- Defensive caps: 2000 hits per document, 600 highlight boxes per page (excess is honestly labelled as truncated).

## Bilingual split view (two modes)

Click the current language in the toolbar and choose **对照** or **分屏**. Select **原文** to return to the original. Each paper remembers its last view (stored in the browser's localStorage: rename/move migrates the record, but a new browser or machine starts back at the original view):

| Button | Mode | What you are looking at | Prerequisite |
| --- | --- | --- | --- |
| **对照** | A: side-by-side page | babeldoc's `-dual.pdf` (original + translation on one doubled-width page) | needs `-dual.pdf` |
| **分屏** | B: two panes | left: original `<paper>.pdf`; right: `<paper>-zh.pdf` | needs `-zh.pdf` |

- **Both artifacts come from babeldoc**: choose **原文 ▾ → 翻译全文为中文**. The reader shows the only available model or preselects your default if you have several. Click **开始翻译** to send paper content to the model. Charges may apply. Open **… → 翻译设置** to check the plugin version or change models. Allow a few minutes for the first installation and translation. The installer is China-network friendly end to end: PyPI is picked by racing the official index against a mirror (with mirror resume and a pip channel behind it); GitHub downloads (uv and the managed Python) automatically route through an acceleration mirror when GitHub is unreachable — **all hash-verified**; a system Python 3.10–3.13 is reused instead of downloading one (anything newer automatically falls back to the plugin-managed 3.12, so engine dependencies never hit install or import failures on too-new Pythons). If the artifact is missing the button is **greyed out with the reason stated** — never a dead click.
- **Synchronised scrolling**: scrolling either pane moves the other to the **same page + same in-page ratio**; whichever pane you are scrolling leads, so the two never fight each other. In paged mode (`▣`) both panes show the same page. **If the Chinese PDF has a different page count, the panes are mapped proportionally** and a one-off notice appears in the status bar.
- **Width**: the split view needs a panel at least **640px** wide; narrower, clicking "分屏" only explains and does **not** switch. Shrinking below 640px while split falls back to the original automatically.
- **Interaction with existing features**: while split, the left pane is the ordinary original view — **formula hotspots stay clickable** (the right pane neither participates in hit-testing nor gets a hotspot layer), the formula panel keeps working, and the **中文** option is disabled during split (to avoid conflicting semantics). Switching to the Chinese / dual view still disables hotspots, exactly as before (the bbox only holds for original pages).
- **An empty translation is never published**: before publishing, the artifact is spot-checked for Chinese content — when every paragraph failed (babeldoc still exits 0), the all-English "translation" is no longer published as success; the error is reported honestly with the full log path kept (issue #31).

## PDF dark mode

When dsh switches to its dark theme, the PDF reading area follows (**follow** is the default). The settings panel and the reader's "A" toolbar button share one config — changing either applies everywhere.

- **Four strength presets**: levels 0–3 from measured curves (white maps to 0 / 6 / 13 / 19), plus brightness / contrast sliders (0.5–1, overriding the preset); theme options are follow / never dark / force light / force dark.
- **How it works & the cost**: whole-page inversion with hue rotation back — **not a content-aware true night mode**. Photos, figures, and colour charts visibly desaturate and shift (measured: pure red `[255,0,0]` becomes pink `[229,134,134]`). For figure-heavy pages, switch it off temporarily (one click).
- **Downloads/exports are always the original bytes**: inversion happens only on screen.

## Per-paper folders (incl. old-library migration)

The new layout gathers every artifact of a paper into one folder `<topic>/<paper>/`: the `.pdf`, translation variants, transcript, study file, and notes all live there, and rename/delete moves the whole folder together.

An existing flat library (artifacts loose in the topic folder) **does not need manual moving**:

- The in-app migration entry produces a **dry-run report first** (which files move, any conflicts); nothing happens until you confirm.
- The migration is **idempotent, interruptible, and revertible**: copy-first-then-delete, any interruption can be resumed by re-running; every step is logged, and one `--rollback` restores everything along the log.
- CLI form: `npm run migrate` (i.e. `node dist/migrate.js`), flags `--data-dir <dir>`, `--dry-run` (default; read-only, changes nothing) / `--apply` / `--rollback <log>`, `--yes`, `--no-hash`; usage errors exit 64, and a corrupt migration log **fails loudly pointing at the line** instead of the classic "rolled back 0 files" false success.
- Running transcriptions or translations block migration (409 busy); execution yields the event loop file-by-file and does not freeze other requests.

## Storage directory: move the library to another disk

The library defaults to `~/.dsh-paper-reader/data` (on Windows: `C:\Users\<you>\.dsh-paper-reader\data`). Imported PDFs, transcripts, generated translations, notes and study records all live there. If the system drive is tight on space, point it somewhere else under **Settings → Paper Reader → Storage directory → Change folder**.

- **Takes effect immediately on save** — no restart. Precedence: the settings page > the profile's `dataDir` > the `DSH_PAPER_READER_DATA` environment variable > the default location; "Reset to default" falls back to the later ones without moving any file.
- **Move existing papers too** (checkbox): the whole library (including the trash and translation versions) is **copied** to the new directory; the plugin switches only after every file has been checked against the manifest and its size, and the settings card shows copy progress. If it fails midway (disk full, no permission, file in use) **nothing is switched** and the original library is untouched.
- **Files in the original directory are never deleted automatically.** If links or other special entries could not be copied, Settings shows their count and example paths. Keep the original directory until you have checked those items.
- Unchecked means **switch only**: current papers stay where they are and the library shows the contents of the new directory. That directory must be empty (or not exist yet) or already be a library — unrelated folders are never forced into reading as a library.
- **Costs and known limitations**:
  - A companion chat's working directory is the absolute path at creation time. After the storage location changes, **past chats are not deleted but no longer show under their paper** (they still point at the old directory); switch back and they reappear.
  - The translation environment `.venv-pdf2zh` does not move with the library: the existing one keeps being used, no reinstall. To take it off the system drive too, delete the `.venv-pdf2zh` next to the old directory — the next translation reinstalls it next to the new one.
  - When the drive the settings point to is unplugged (external disk, USB stick), the sidebar reports "storage directory unavailable" and the `list_papers` tool reports the reason instead of showing an empty library; plug it back in and refresh.
  - A drive root, system directory, user directory, the dsh data directory, the temp directory, **or any of their parents** cannot be the storage directory.

## Nested subtopics

Topics can contain subtopics to any depth (limits: 16 levels, 100 chars per segment); rename and move-under-another-parent are supported.

- Deleting a non-empty topic still goes through the clear-plan + typed-name confirmation: the plan lists every paper in the **entire subtree**, and any paper with a running session or in-flight translation blocks the delete (409) — you never see just the first level.
- Creating / renaming / uploading runs **collision prechecks**: hitting an existing paper folder, old flat-layout artifacts, or a same-name-different-case object is a 409 naming the real on-disk entry — data is never silently shadowed.
- Over-long topic names from old libraries (beyond current limits) can still be **deleted, renamed, and cleared** (boundary operations skip the length limit); you just cannot create new structures with those names.
- **Drag a paper onto another topic**: drop the paper row on the target topic to move it — the same path as "⋯ → Move to..." (the PDF, translations, notes, highlights and study records move together; sessions follow new uploads. For older path-based sessions, past chats are kept but detach from the new location). Hovering over a collapsed topic for a moment expands it, so deep subtopics are reachable without letting go first; dropping back on the current topic is a no-op. Moving a topic itself still uses "Move to..." — topics are not draggable, to avoid clashing with the official sidebar's drag handle.

## Scoped asking

After selecting text and clicking **提问** (Ask), choose a scope above the question box. The options are **this paper** (default) or **this topic (including all subtopics)**. Only that scope's directory contents and retrieval hits reach the model; out-of-scope content never appears.

- **Honest budget**: body text + hit fragments share a 40,000-character cap, manifests cap at 2,000; truncation is marked per paper (`full` / `truncated` / `omitted-no-room`…), and wholesale omissions say exactly who was omitted — no silent shrinking.
- **Honest name conflicts**: same-named papers inside a scope (different subtopics) are both explicitly omitted (`omitted-duplicate`) with reasons — one is never quietly picked over the other.
- **Missing scopes error**: a topic that was renamed or deleted returns 404 rather than assembling an empty-but-normal-looking scope.
## Long-document performance & view switching

Aimed at papers of dozens or hundreds of pages, and at reading that keeps flipping between the original and the Chinese version.

- **Scroll mode** renders documents of any length on demand. Visible pages take priority. The reader prefetches about 0.8 viewport above and below. Beyond two viewports it drops canvases, text, annotation layers and formula geometry, keeping placeholders. Navigation targets stay protected until positioning finishes. Scrolling back rebuilds the page.
- **Paged mode** draws only the current page in each pane.
- **Switching views** reuses cached pages where possible and redraws missing layers on demand. Leaving split view recalculates the fit for the full pane.
- **Switching language or reopening a paper no longer re-sends the PDF**: `/api/pdf` sends an `ETag` (file mtime + size) and `Last-Modified`, so the browser gets a 304 on a hit; **re-translating changes the file and therefore the ETag**, so you never see a stale translation.
- **Each paper remembers where you stopped reading**: switch to another paper and back, or quit and reopen the app, and you land where you left off (scroll mode keeps the position within the page; paged mode keeps the page number). It is stored locally in the browser, per paper, and survives rename, move and restore from the trash. Citation jumps open the cited page while keeping your previous reading position during a temporary check. To start over: type 1 in the page box or press Home.
- **Sidebar reading progress**: each paper with recorded progress shows a percentage calculated as **current page / total pages** beside its title. This is the current reading position, not a page-by-page coverage measure, so going back to an earlier page lowers the percentage. **Reaching the absolute bottom shows 100%**, even when a tall viewport's top edge is still on the previous page; the saved restoration position remains pixel-accurate. Rows stay at the compact 24px height with no progress track under the title and no redundant popups; unread rows leave this space blank and can be found with the Unread filter, and reaching the last page shows a green completion state. Progress shares the same browser-local record as reading position: it does not follow the library folder or move to another browser. Positions saved by older versions still restore and show **Resume** rather than being mislabeled unread; opening that paper once adds the total page count and enables the percentage.

**Known limits (stated plainly)**：

- Without IntersectionObserver, the reader still refreshes the viewport when scrolling pauses.
- Text on placeholder pages is not in the DOM, but **find-in-document is unaffected** — its index is built on the pdf.js text layer rather than the DOM, so the whole paper stays searchable and a jump paints the target page first.
- There is a brief empty placeholder between a page entering the viewport and being painted; that is the cost of on-demand rendering, and not pre-rendering farther pages is what keeps memory in check.
- Formula hotspots and note underlines exist only for **painted pages**; they are filled in when you scroll back or jump.
- Very long bilingual documents (e.g. a `-dual.pdf` with doubled page width) held in the view cache at the same time noticeably raise memory use; switching papers releases inactive documents automatically.

## Library management details

- Renaming happens inline on the topic/paper name (Enter saves; Esc or clicking elsewhere cancels). **⋯ → Move to…** on a paper selects a destination topic and moves its PDF, transcripts, translations, study profile, and notes together; a legacy flat paper is gathered into a per-paper folder during the move
- **Clear hierarchy**: a VSCode-style, low-contrast vertical guide marks the topic level, with the paper icon and title indented an extra 8px. Nested topics keep their indentation and disclosure arrows; the current paper uses only its background for selection, with no branch ticks or short blue indicator bar. Rows stay at 24px
- **With many papers**: the sidebar list scrolls inside its own area — the buttons on the "Library" row stay put, and there is a scrollbar on the right (draggable), so the last paper is always reachable. The available height is recalculated when the window, the sidebar layout, or topic expansion changes
- Deletion = **moved to trash** `data/.trash/<timestamp>/` (with a manifest). The **Trash button** under **Library → ⋯ More** shows what is in there, with **Restore** or **Delete forever** per entry and a one-click **Empty trash**; the trash is never cleaned up automatically, so empty it by hand when needed
- **Restore** puts the whole paper back into its **original topic** (recreating the topic if it was deleted; a paper deleted from the legacy flat layout is gathered into a per-paper folder). It **never overwrites**: if a paper with the same name is already there, the restore is refused and the conflict is named. Past chats of the paper are listed under it again (deletion never touched the sessions themselves)
- The sidebar hides folders containing only scripts, images or other ordinary files. The files stay on disk. Topics you create in the app remain visible even when empty. To show a hidden folder again, create a topic with the same name in the same location.
- **Delete topic** lets you expand each paper to review its associated files. A separate section shows the count and size of other files. **Review contents** shows up to 200 relative paths. Totals include hidden files and extra files inside paper folders and subfolders. Directories do not count as files. By default, only papers and their associated files move to Trash. Other files stay in place. If you retain files inside a paper folder, move that folder aside before restoring the paper.
- Select **Also move other files to trash** and type the full topic path to move the entire folder to Trash as one restorable entry. Changes require a fresh review. Links or special files stop the operation. Restoring never overwrites an existing folder.
- Trash also supports “Other files from topic X” entries from earlier versions. Entries that cannot be restored safely show the reason and only offer **Delete forever**.
- Files moved to trash = the paper's same-named artifacts: `<paper>.pdf`, `.txt`, `.pages.json`, `.transcript.json`, `.mineru.md`, `.mineru.json`, `.embeddings.json`, `.study.json`, `.notes.json`, `.highlights.json`, `.zotero.json`, `.paper.json`, `.attachment-<UUID>`, plus translation variants `<paper>-en.pdf` / `-zh.pdf` / `-dual.pdf` (including leftover `.tmp-*`); chat history is **not** deleted (it lives in dsh's session store)
- **Preconditions**: deletion/rename/move is refused while the paper has a running session, a translation in progress, or another delete/rename/move in flight
- **Safety boundary**: deletes/renames/moves only ever touch the library directory; path traversal (`..`, absolute paths, symlink escapes) is rejected; a mid-way failure rolls back already-moved files
- Renames and moves within a library preserve records, attachments, transcripts, translations, study profiles and notes. Sessions for new uploads and imports follow the paper. Older path-based sessions stay in dsh and detach from the paper. Case-only renames work on macOS and Windows.
- Oddly named files placed into `data/` by hand (e.g. `.hidden.pdf`) can still be deleted/renamed — nothing becomes a visible-but-undeletable orphan

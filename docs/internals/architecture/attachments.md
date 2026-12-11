# Chat Attachments

Users attach PDFs, images, Word documents, spreadsheets, and plain-text files to a chat turn. One invariant shapes the subsystem:
**the bytes are never stored off-device. They leave only in-flight, inside the request that answers the turn.**

## Limits and accepted types

| Limit                        | Value  | Where                                                                                                                          |
| ---------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Files per message            | 10     | `maxAttachmentCount`, `chat-prompt-input.tsx`                                                                                  |
| Bytes per file (post-shrink) | 25 MB  | `maxAttachmentBytes`, `chat-prompt-input.tsx`                                                                                  |
| Compression threshold        | 10 MB  | `compressionThresholdBytes`, [`src/files/compress/compress-attachment.ts`](../../../src/files/compress/compress-attachment.ts) |
| Unpacked size per XLSX       | 32 MiB | `maxUnpackedMib`, [`src/files/transformers/xlsx-to-text.ts`](../../../src/files/transformers/xlsx-to-text.ts)                  |
| Unpacked XML per PPTX        | 32 MiB | `maxUnpackedMib`, [`src/files/transformers/pptx-to-text.ts`](../../../src/files/transformers/pptx-to-text.ts)                  |

Accepted types: PDF, PNG/JPEG/WebP/GIF, DOCX, XLSX, PPTX, and Markdown/plain text/CSV/JSON.

## Where the bytes live

Bytes go to IndexedDB (`thunderbolt-files`, [`src/lib/file-blob-storage.ts`](../../../src/lib/file-blob-storage.ts))
keyed by a fresh UUID. An `[id, size]` index (database version 2) lets the export read sizes without
loading any bytes. The version only moves forward: once a browser has opened version 2, code that still asks for
version 1 (a tab left open from before the upgrade, or a rolled-back build) can't open the store until it reloads or
upgrades. That is accepted; every function opens and closes the database per call, so an old tab never blocks the
upgrade either. The message carries only the key:

```ts
type AttachmentData = {
  localFileId: string
  filename: string
  mimeType: string
  deliverAs?: 'text' | 'images'
}
```

It rides the message as a `data-attachment` part ([`src/lib/attachments.ts`](../../../src/lib/attachments.ts),
[`src/types.ts`](../../../src/types.ts)). AI SDK `data-*` parts are UI-only (`convertToModelMessages` ignores them), so
a persisted message is inert until a transport hydrates it at send time.

One exception: the Deepset-backed ACP agent posts each embedded resource to Deepset's `temporary_files` endpoint for
the run's duration rather than indexing it into a workspace
([`backend/src/haystack/acp-server.ts`](../../../backend/src/haystack/acp-server.ts)).

### Why `putAttachment` copies the bytes

A `File` from an `<input>` or a drop is a path reference, and IndexedDB persists it as one, so moving or editing the
source makes later reads throw `NotReadableError`. Stateless chat re-reads the whole history per send, so one
invalidated file poisons the conversation. Hence the one-time `detachBytes` copy.

### What follows from the invariant

- **Attachments do not follow a chat to another device.** The reference syncs (inside `chat_messages.parts`,
  end-to-end encrypted, [`src/db/encryption/config.ts`](../../../src/db/encryption/config.ts)), the bytes do not.
  `getAttachment` returns `null` there: the AI SDK path sends the turn without it, the built-in and ACP transports
  substitute a note naming the file. The card renders the filename, not the thumbnail.
- **The data export carries the files separately.** The backup archive holds each file a message refers to as
  its own entry, and the importer restores the bytes before the rows, never over a stored file. An older JSON export
  round-trips only the reference. See [export-format.md](export-format.md).
- **A project knowledge base could never have held file bytes**, which is why the removed version stored extracted
  text. See [projects.md](projects.md#knowledge-and-why-it-isnt-here).

## Entering the app

The composer ([`src/components/chat/chat-prompt-input.tsx`](../../../src/components/chat/chat-prompt-input.tsx)) is the
only door: paperclip, drag-and-drop, and paste funnel into one `addFiles`. Paste is intercepted only when the
clipboard carries files; a pasted screenshot arrives unnamed and is given a synthetic, extension-bearing name.

Acceptance is by MIME type **or** extension, because a file picker reports `.md` with an empty `type`.
[`resolveTextMimeType`](../../../src/files/transformers/index.ts) then normalizes it to `text/plain`: delivery mode is
chosen from the MIME type, and an empty type routes a file as native bytes the model cannot read.

### Compression runs before the cap, not after

| Input           | What happens                                                                                                                                                                             |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PNG/JPEG/WebP   | Downscaled to a 2048px longest edge, re-encoded as WebP at quality 0.82 ([`compress-image.ts`](../../../src/files/compress/compress-image.ts))                                           |
| GIF             | Excluded; canvas re-encoding would flatten an animation to one frame                                                                                                                     |
| PDF             | Lossless re-save through pdf-lib with object streams ([`compress-pdf.ts`](../../../src/files/compress/compress-pdf.ts)); sheds unreferenced objects, does not recompress embedded images |
| Everything else | Passes through; generic byte compression is pointless when the model has to read the bytes                                                                                               |

`maybeCompressAttachment` runs before the size check, so a 30 MB phone photo can shrink under the 25 MB limit
instead of being rejected. Failures log and return the original, as do the image and PDF paths when the result is
not smaller.

The image path decodes with `imageOrientation: 'from-image'` because canvas encoding drops EXIF, so a portrait photo
would come out sideways with no metadata left to correct it.

## Delivery is native-first

| Transport                                                                                        | Current-turn attachment becomes                                                                        |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| AI SDK ([`src/lib/attachments.ts`](../../../src/lib/attachments.ts))                             | A `file` part with the bytes as a data URL, one image part per page under `deliverAs: 'images'`        |
| Built-in agent ([`src/acp/built-in-conversation.ts`](../../../src/acp/built-in-conversation.ts)) | Text plus Pi `image` blocks; PDF/DOCX/PPTX extract to text, written to the workspace when tools are on |
| ACP ([`src/acp/acp-adapter.ts`](../../../src/acp/acp-adapter.ts))                                | An embedded `resource` block (base64) when the agent advertises `embeddedContext`, else text           |

`defaultDeliveryMode` ([`src/files/transformers/index.ts`](../../../src/files/transformers/index.ts)) returns `'text'`
for plain-text MIME types and for xlsx and pptx (no provider accepts a spreadsheet or a deck as a native file part, so native-first would only buy a guaranteed rejection and a retry), and `undefined` (native bytes) otherwise. An explicit `deliverAs` overrides it, and is how
remediation records its decision durably enough to survive `regenerate()` and a reload.

### Only the current turn is delivered in full

`hydrateAttachmentsAsFileParts` sends the latest user turn's attachments at full fidelity and reduces every
**earlier** turn to extracted text, or a bare `[Attachment: name]` line when nothing extracts.

Stateless chat replays the whole history per send. Re-inlining old bytes would bloat every request, and would
poison the thread if one historical attachment became undeliverable: the bad part replays forever and every later
send fails, including a plain-text follow-up. For the same reason a missing attachment is not an error, the reference part stays (dropped from model
input by `convertToModelMessages`) and the turn goes without it.

An attachment whose read or text extraction throws is not an error either. The AI SDK path, the built-in agent and
ACP all put `[Attachment "<name>" could not be read: <reason>]`
([`unreadableAttachmentNote`](../../../src/lib/attachments.ts)) in its place, so the model can tell the user why, and
send the rest of the message. The built-in agent re-prepares the whole history every turn, so there one throw would
otherwise break every later turn and manual compaction.

### The built-in agent queries text attachments from its workspace

When the turn's tools are on, every attachment the built-in agent receives as text is also written into the thread's
[harness workspace](in-browser-agent-harness.md#attachments-in-the-workspace) under
`attachments/<localFileId>/`, and the prompt carries its path plus a bounded preview: the whole content when short,
otherwise the first 200 lines (16,000 characters) and a marker saying how much was cut. One rule covers every size, so
short files read exactly as before, and a 10,000-row export no longer overflows the context window: the model
aggregates it with `bash`.

- **Tabular files land as TSV.** A CSV becomes `<name>.tsv` and each xlsx sheet `<sheet>.tsv` (sheet names that clean up
  to the same name get a ` (2)` suffix)
  ([`src/files/tabular.ts`](../../../src/files/tabular.ts)). The browser shell has no CSV parser, and `awk -F,`
  silently splits a quoted `"Hertz, LLC"` into two columns; tabs and line breaks inside a field become spaces so
  `awk -F'\t'` always sees the original columns. A CSV that doesn't convert cleanly (other delimiters, malformed
  quoting, ragged rows) keeps its original text. Other text (txt/md/json, extracted PDF/DOCX/PPTX) is written as text.
- **A sheet keeps its row numbers.** A blank row stays in the sheet's `.tsv` as an empty line, so line N is row N,
  as the harness prompt tells the model. The text the model reads, in the preview or inline, leaves blank rows out and
  starts every other line with `Row N:`, so the model never counts lines to name a cell. As in the `.tsv`, line breaks
  inside a cell become spaces, so each row is one line and a truncated preview never ends inside a cell.
- **History turns use the same shape**, so a harness rebuilt from history cannot overflow on an old attachment either.
- **IndexedDB stays the source of truth.** The full set is rewritten every send, so a model edit, a reload, the
  in-memory fallback, or a removed workspace all recover on the next send. A failed write is logged, not fatal.
- **Office edits read the original bytes.** The workspace holds only the extracted text, so `run_office_script` reads
  an attached `.docx`, `.xlsx` or `.pptx` from IndexedDB by its file name or id. It looks in the workspace only for a name
  that none of the thread's stored files has ([prompt and tools](prompt-and-tools.md)).
- **The label of an Office attachment points at the original.** It calls the workspace file a text copy and says the
  original is stored too. Then it tells the model not to say the file did not arrive, or to ask for it again, unless
  the tool cannot find it. The model needs no tool call to confirm it has the file. It answers from the text copy, and
  lists the file in the tool's inputs only to edit it or build a file from it: by name for the newest file with that
  name, by id for that exact file. With only `saved as <name>.txt`, models often told the user the original had not arrived.
  The exception keeps a re-upload possible when the file really is gone, as in a conversation resumed on another
  device. The wording was compared with close alternatives on real models, so measure any change to it. A compaction
  summary drops the label with the rest of its turn; the harness prompt and the tool description, which compaction
  never touches, still say that an edit reads the original.
- **Tools off means inline.** With no `bash` to query with (`toolUsage === 0`), attachments are inlined whole, as on
  the AI SDK path.

### Why ACP degrades instead of rasterizing

An ACP agent parses files itself, so native bytes are the right default. `embeddedContext` is not in the ACP
baseline (only `Text` and `ResourceLink` are guaranteed), so without it a text-extractable PDF or DOCX goes as an
extracted `text` block and anything else gets a visible "could not be delivered" note.

That is **not** the remediation ladder: ACP never rasterizes, because a harness wants real bytes rather than our
lossy page images. A `deliverAs` the ladder set is still honoured, both `'text'` and `'images'` send extracted text
on the embedded path.

## The transformer registry

[`src/files/transformers/index.ts`](../../../src/files/transformers/index.ts) maps lazy loaders keyed
`"<source-mime>-><target>"`, where target is `'text'` or `'images'`:

| Key                       | Module                                                                 | Dependency              |
| ------------------------- | ---------------------------------------------------------------------- | ----------------------- |
| `application/pdf->text`   | [`pdf-to-text.ts`](../../../src/files/transformers/pdf-to-text.ts)     | pdfjs-dist              |
| `application/pdf->images` | [`pdf-to-images.ts`](../../../src/files/transformers/pdf-to-images.ts) | pdfjs-dist              |
| `<docx mime>->text`       | [`docx-to-text.ts`](../../../src/files/transformers/docx-to-text.ts)   | mammoth                 |
| `<xlsx mime>->text`       | [`xlsx-to-text.ts`](../../../src/files/transformers/xlsx-to-text.ts)   | read-excel-file, fflate |
| `<pptx mime>->text`       | [`pptx-to-text.ts`](../../../src/files/transformers/pptx-to-text.ts)   | fflate, xmldom          |

Text-ish types (`text/*`, `application/json`) resolve to
[`text-passthrough.ts`](../../../src/files/transformers/text-passthrough.ts) with no entry.
mammoth only extracts text. The DOCX preview is not a transformer: see [DOCX preview](#docx-preview).

`pptx-to-text` gives each slide a `## Slide N` heading, with its title placeholder's text after the number. The
slide's other text follows, with each table row on one line and its cells separated by tabs, and then its speaker
notes. Slides come in the order the deck shows them. A deck made by `pptxgenjs`, as the agent makes one, has no
placeholders, so its titles are plain lines. The slide number, date, header and footer are left out. Content a file
gives twice, as a choice and as a fallback for older apps, counts once, as the choice the slide shows.

The text is never longer than the XML it comes from. Each slide and notes page is read once, however many times the
deck lists it. One walk over each page gives every piece of text a single owner, the outermost paragraph or table
row around it, so text a crafted file nests in many paragraphs, runs or rows is not copied once per level; 256
nested paragraphs around 4 MiB of text had made a gigabyte. The walk keeps its own stack, and a part nested more
than 256 levels deep is refused before xmldom parses it, because xmldom slows with the square of the depth when each
level declares a namespace. The depth check is a scan, not a parser. It counts every start tag, and an empty element
at its own depth, and it refuses what it could misread: a closing tag with nothing open, markup that never ends, a
`<` inside a tag and a document type declaration. xmldom reads on past some of these, and stops at others; the check
does not depend on which. Only the XML parts are unpacked, so pictures and video cost nothing.

The model gets a message in place of the text when the deck's XML unpacks to over 32 MiB, when it lists more than
65,535 parts, when a part unpacks to more than it declares ([zip limits](#zip-limits)), when a part nests too deep,
or when the deck has no slide that can be read. Charts, pictures and diagrams, SmartArt among them, contribute no
text.

Loaders are dynamic imports, keeping pdfjs, mammoth, read-excel-file, fflate and xmldom out of the entry bundle.
`pdf-to-images` caps at `maxPages = 10`, `renderScale = 2`: legible to a vision model, bounded so a long scan does not
fire hundreds of images at a provider. Both PDF transformers open the file through `readPdf`
([`load-pdfjs.ts`](../../../src/files/transformers/load-pdfjs.ts)), which gives each file its own pdfjs worker.
`pdf-to-images` also gets a renderer of its own, as the [PDF preview](#pdf-preview) does; reading text needs none. A
read still running after 30 seconds is stopped: pdfjs gets one second to clean up, then the workers are terminated,
which ends even a page halfway drawn, and the file's fonts are removed from the page. The model is told the file took
too long. The limit cannot stop a page drawing on the main thread, where pdfjs draws when its renderer cannot, so
`pdf-to-images` stops such a page before it draws and the model is told which page could not be drawn. Each page's
decoded contents are freed once its image is made.

`xlsx-to-text` starts no Worker. read-excel-file starts `blob:` Workers to inflate large compressed sheets, and the
desktop and mobile app's CSP blocks them, so fflate first rewrites the workbook's zip with every entry stored
uncompressed. Before unpacking anything, `xlsx-to-text` reads the zip's directory and refuses a workbook over 32 MiB
unpacked, one with more parts than a rewritten zip can list (65,535), one with two files of the same name, or one with
a part named `__proto__`, which unpacking would turn into the prototype of its result. Each
refusal reaches the model as a could-not-be-read note. A deflated entry inflates to at most the size it declares, but a
stored entry is copied at its stored size, so each entry counts at the larger of the two and the total bounds memory
use. WebKit's memory peaks at about 16 times the unpacked size while reading, so the 32 MiB limit keeps it near
0.5 GiB.

### Adding a file type

One registry entry plus its module; `hasTransformer`, `getTransformer`, hydration, and the ladder all route off the
map. If the type is also new to the composer, add it to `acceptedAttachmentMimeTypes` and
`acceptedAttachmentExtensions`, and to `plainTextExtensions` if the OS reports an empty MIME type.

## The remediation ladder

A model rejecting a natively-sent file triggers convert-and-retry rather than an error.
[`use-attachment-remediation.ts`](../../../src/components/chat/use-attachment-remediation.ts) walks three rungs,
**native → text → images**, bounded by the terminal `images` rung.

`nextRemediationTarget` is the pure core; `pickTarget` feeds it the per-file capabilities. Only the first hop
inspects the text layer: a PDF with at least `minUsefulTextLength` (16) trimmed characters is a digital document and
goes to text; one with none is a scan and jumps straight to images.

### Three details that keep it from misfiring

- **Only a genuine content rejection triggers it.** `isContentRejectionError`
  ([`src/lib/error-utils.ts`](../../../src/lib/error-utils.ts)) requires a 400 or 422 and excludes rate limits, context
  overflow, structured tool-parameter errors, and a model rejecting the request's tools, none of which a conversion
  fixes. Status extraction covers the Pi
  path's flattened string errors (`getPiErrorStatusCode`), not just JSON bodies.
- **The starting rung is the mode currently in effect**, not the raw `deliverAs`. A plain-text file already going out
  as text would otherwise be re-sent text→text and then falsely declared unreadable.
- **Each delivery state is auto-attempted at most once**, keyed by message id plus every attachment's current mode. A
  rejection already present on first render is seeded into that set: it is a stale failure from a reopened thread,
  not a fresh send.

### What the UI does with it

`suppressError` is computed during render so the error frame before an imminent retry never paints.
`deliveryExhausted` makes the error UI show file-specific guidance ("this model couldn't read the attached file")
and drop the Retry button ([`error-message.tsx`](../../../src/components/chat/error-message.tsx)).

After a conversion the sent bubble offers the remaining modes as manual "Resend as text/images" controls
([`message-bubbles.tsx`](../../../src/components/chat/message-bubbles.tsx), wired only for the latest user turn by
[`chat-messages.tsx`](../../../src/components/chat/chat-messages.tsx)). A clean native send shows no resend affordance.

## Viewing

| Card type            | Renders                                                                                                                                                                                                                      |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PDF, image, DOCX     | Blob read through `useLocalDocumentBlob` ([`src/widgets/document-result/use-document-blob.ts`](../../../src/widgets/document-result/use-document-blob.ts)); the DOCX branch renders its pages as a [snapshot](#docx-preview) |
| PPTX, XLSX           | An icon for the file type. The side view renders a deck as a [snapshot](#pptx-preview) and a workbook as a [grid](#spreadsheet-preview)                                                                                      |
| Markdown, other text | A snippet read straight from the store ([`text-snippet.tsx`](../../../src/components/chat/text-snippet.tsx))                                                                                                                 |

The card ([`file-card.tsx`](../../../src/components/chat/file-card.tsx)) renders a thumbnail per type, with react-pdf
lazily imported. Clicking a sent attachment, or the chip of a file the agent created, opens it in the side view as a
`local-file` ([`src/content-view/sideview.tsx`](../../../src/content-view/sideview.tsx)). A non-native delivery mode
shows as a badge on the card.

### PDF preview

The card's thumbnail and the side panel show a PDF with react-pdf, through
[`PdfDocument`](../../../src/widgets/document-result/pdf-document.tsx) and
[`BoundedPdfPage`](../../../src/widgets/document-result/bounded-pdf-page.tsx). The app ships only pdfjs's legacy build,
which runs on the oldest Safari and WebKit the app supports. `vite.config.ts` points react-pdf's two pdfjs imports and
the app's own at it, through [`src/files/pdfjs.ts`](../../../src/files/pdfjs.ts), so the build holds one copy.
`pdfjs-dist` is a direct dependency pinned to the exact version react-pdf pins, so `bun.lock` holds one copy too.
Upgrade the two together. `PdfPageCanvas` also imports three things react-pdf does not document, from its `dist`
folder: `isAbortException` and `makePageCallback` (`dist/shared/utils.js`) and `StructTree` (`dist/StructTree.js`).
When upgrading react-pdf, check they still exist and behave the same; a moved file fails the type check and the build.

Each open PDF has two workers of its own ([`pdf-workers.ts`](../../../src/files/pdf-workers.ts)). pdfjs's worker
parses the file. Its renderer draws the pages on an offscreen canvas and sends each finished frame back.
[`PdfPageCanvas`](../../../src/widgets/document-result/pdf-page-canvas.tsx) asks pdfjs to draw without a 2D context of
its own, which is what sends the work to the renderer, so a page that is slow to draw does not freeze the app. The main
thread copies the frames onto the page's canvas and still builds the text and link layers. If the renderer cannot
start, pdfjs draws on the main thread, as it did before.

A document's pages draw one at a time, in the queue `PdfDocument` gives them. pdfjs decodes the whole of a page's
contents before it draws the page or reads its text, so pages drawn all at once hold all their decoded contents at once.
A page's turn ends when its drawing ends, fails or is cancelled, and a page that leaves the panel hands its turn on.
Before the turn ends, pdfjs is asked to free the page's decoded contents, which it otherwise keeps for every page it
has drawn. `BoundedPdfPage` reads a page's text, to check it against the limits below, in the same queue after the page
has drawn, so the pages draw first and their text reads follow one at a time. react-pdf's text layer reads the text
twice more, and the page keeps its turn until that layer is drawn. A page that leaves the panel skips a text check
still waiting in the queue, or stops the one under way and hands its turn on at once, without waiting for pdfjs to
answer. A page that takes very long to draw delays the pages after it, but not the rest of the app.

The limits are the same in both cases. A canvas holds at most `maxPageCanvasPixels`, the side panel's pages share
`maxPreviewCanvasPixels`, and a card's thumbnail gets `maxThumbnailCanvasPixels` (all in
[`pdf-limits.ts`](../../../src/files/pdf-limits.ts)). The side panel draws at most 50 pages. A page whose text or links
pass their share of `maxPreviewTextItems`, `maxPreviewTextChars` or `maxPreviewAnnotations` is drawn without that layer,
and the panel says so once. pdfjs skips a picture whose declared size passes `maxImageSize`. pdfjs 6.5 compiles a
PDF's PostScript calculator functions to WebAssembly where it can and interprets the rest; it builds no JavaScript from
a PDF.

When a preview closes, its renderer is terminated at once. pdfjs's own clean-up waits for the worker to answer, and a
worker busy with the file never does. So the worker is stopped once it answers, or after 10 seconds. pdfjs removes the
file's fonts from the page only when the worker answers, so after the 10 seconds the app removes them itself. pdfjs
names each font after its document (`g_<docId>_…`), which lets the app remove that file's fonts and no other.

pdfjs's support files come from `node_modules/pdfjs-dist` and are never committed: the standard fonts, for a font a
PDF names but does not embed; the character maps of CJK text; the JPEG 2000 and JBIG2 decoders; and the colour
profile for CMYK colours. The `pdfjs-assets` plugin in `vite.config.ts` serves them at `/pdfjs/` from the dev server
and copies them into every build, so the web app and the desktop and mobile apps load them from their own origin.
nginx serves .mjs files as JavaScript and answers 404 for a missing /pdfjs/ file. Every document gets their URLs from
`pdfDocumentOptions`, which puts them under the app's base path, so an app served from a sub-path such as `/office/`
fetches `/office/pdfjs/`. pdfjs fetches a file only when a PDF needs it. pdfjs fetches
them from its worker when the app runs on an `http` or `https` origin. On a `tauri://` origin (the macOS and iOS
apps) the main thread fetches them instead, and pdfjs then converts ICC colours without its colour management
library, so CMYK colours there come out close but not exact. The fallbacks for browsers without WebAssembly and the
engine for scripts in PDF forms are left out: the app needs WebAssembly anyway and runs no PDF scripts.

### DOCX preview

[`docx-snapshot.ts`](../../../src/widgets/document-result/docx-snapshot.ts) renders a DOCX's pages with
`docx-preview`, loaded only when a DOCX opens. The same snapshot shows in the side panel, on the attachment card, and
for a document opened from a search result. The file is untrusted, so:

- The pages are built in a document with no window, so nothing in them loads or runs while they render. The
  library's altChunk support is off: an altChunk is HTML from the file, which it would show in a frame with no
  sandbox.
- The result is a static page in an `<iframe sandbox="">`. Its policy loads only its inline styles and `data:`
  pictures and fonts. Links lose their targets. So that the markup reads back as built, an inline picture's wrapper
  becomes a `<span>` (a `<div>` would close its paragraph), and legacy VML drawings drop the size the library measures
  for them, which is 0 with no layout. Word's Symbol and Wingdings bullets are private-use characters only Windows
  draws, so they become the Unicode characters that look the same.
- CSS that carries text from the file, such as a font name, has its `<` escaped, so it cannot close the style
  element.
- A file over 10 MiB, one whose `word/document.xml` unpacks to over 3.5 MB (about 1,000 pages), one whose parts unpack
  to over 32 MiB in all, or one that lists more than 65,535 parts gets a refusal, and Download still works. The app
  unpacks the parts itself ([zip limits](#zip-limits)) and gives the library a copy stored without compression,
  because the library's zip reader unpacks a part in full before it checks the size the file declares. Part names resolve as that
  reader resolves them, so `word/x/../document.xml` counts as `word/document.xml`. A main part under another name is
  held to the 32 MiB total only.
- A file the library cannot read, damaged or using something it does not handle (a delimiter equation with no
  properties, for one), shows that it can't be previewed, and Download still works.
- Pages wider than their frame, on the card or in the panel, scale down to its width. Where `pagesZoomToFit` holds,
  the view adds `fitStyle` (both in `snapshot.ts`) after the markup, and CSS `zoom` lays the pages out again at that
  size. That keeps thin table borders that Firefox drops from a frame scaled with `transform`. `pagesZoomToFit`
  measures a hidden block once per view, because a syntax check is not enough. Safari 26 parses the zoom but computes
  `tan(atan2())` wrong when one side is a container unit: the pages kept their full width, cut off on the left, or
  shrank to a narrow column of slides. It also holds zoomed text to at least 9px, so even a right zoom would lay a
  page's text out bigger than the rest of the page, and a card's lines would wrap early. Safari before 16 lacks
  container units.
  In those browsers, the macOS app and iOS included, the frame keeps the pages' width and is drawn smaller with
  `transform`, which keeps the text and the borders in proportion. On a phone the panel lays the pages out again at
  its width instead, so the text keeps its size
  ([`snapshot-pages.tsx`](../../../src/widgets/document-result/snapshot-pages.tsx)).
- WebKit at 3 device pixels per CSS pixel, as on an iPhone, drops a collapsed table border thinner than 2 device
  pixels: a document's default 0.5pt border at full size, and thin borders on pages drawn smaller with `zoom` or with
  `transform`. So on a screen that dense, every snapshot gives its tables separate borders, which every engine draws.
  A border two cells share is then drawn twice: 2 device pixels in WebKit, and 2 CSS pixels instead of 1 in Chromium
  and Firefox. The text under a table moves down by a pixel or so. A table's own cell spacing is kept.

The size and unpacking limits, the page's policy and the two refusals live in
[`snapshot.ts`](../../../src/widgets/document-result/snapshot.ts), which the PPTX preview shares.

### PPTX preview

[`pptx-snapshot.ts`](../../../src/widgets/document-result/pptx-snapshot.ts) renders every slide with
`@aiden0z/pptx-renderer`, loaded only when a deck opens, into a static page for the same sandboxed frame as the DOCX
preview. The same preview shows for a deck the user attached and for one the agent made. The attachment card shows a
deck icon rather than a slide, because a thumbnail would render the whole deck for every card.

- The renderer needs layout to fit text and draw charts, so it lays the slides out in a hidden frame whose document
  has the snapshot's policy and runs no script. It writes colors from the file into CSS as it finds them, so a color
  can close a gradient and add `url(...)`. While it builds a slide, it attaches the slide to `document.body` to
  measure the text. The preview builds each slide with `document.body` standing for the frame's body, so the slide is
  laid out under the frame's policy, which blocks the URL. Laid out in the app's page, the URL reached the network,
  even under the desktop app's policy, which allows pictures from `api.thunderbolt.io`.
- It runs with `externalMedia: 'block'`, so it requests no picture, fill, video or audio from outside the file. With
  the library's default, `'allow'`, a hostile deck fetches its outside pictures while it renders. The PDF fallback for
  EMF pictures, which starts `blob:` Workers, is off, and so are embedded fonts, which would load into the app's page
  rather than the frame's.
- The file's pictures go to the renderer as `data:` URLs in place of the `blob:` URLs it would make, which the frame's
  policy blocks. The renderer still makes `blob:` URLs for audio and video and leaves them to whoever owns the media
  cache, so the preview revokes them when it is done. Each chart is drawn with animation off and its canvas becomes a
  picture of it. Links lose their targets; the library already drops `javascript:` ones.
- The DOCX limits on size, unpacking and parts apply, and so does a limit of 200 slides, counted as the renderer
  counts them. A snapshot renders every slide, and 200 painted in about a second in Chromium and WebKit. Past a
  limit, or for a file the renderer cannot read, the panel shows a refusal and Download still works.
- A picture on a master or layout, such as a logo or a background photo, is written into the markup of every slide
  that shows it. A 2 MB background on 200 slides came to half a billion characters and gigabytes of memory, so the
  slides' markup is limited to 32 Mi characters. It is counted from each element's tag, attributes and text as each
  slide renders, and again once the charts are pictures, so a deck past the limit stops early and its markup is
  never built. Writing each picture once, as a CSS variable, does not work: Chromium drops a custom property that
  long, and SVG pictures and video posters cannot use one.
- Video, audio and chart tooltips do not work in a snapshot. Theme table styles are ignored, so white header text
  can become invisible.

### Zip limits

[`unzip-within-limits.ts`](../../../src/files/unzip-within-limits.ts) unpacks the DOCX and PPTX previews and the
PPTX text. It reads the zip's central directory, as unzip tools and JSZip do. Each part counts against the total at
the larger of its packed and declared sizes, and a deflated part is inflated in 16 KiB steps that stop at the size it
declares. `fflate.unzipSync` sizes a part's buffer the same way, but it inflates the whole part and drops what does
not fit. A 1 MB file that declared tiny parts kept the main thread busy there for about twelve seconds per GiB it
really held, measured under Bun. Encrypted and ZIP64 parts are refused as unreadable, because Office files are far
too small to need ZIP64. Part names are read as UTF-8, as JSZip reads them, since tools that zip a folder leave the
UTF-8 flag off.

### Spreadsheet preview

An `.xlsx` or `.xlsm` opens as a read-only grid ([`src/components/xlsx-preview/`](../../../src/components/xlsx-preview)),
in its own lazy chunk. The grid starts a Worker ([`xlsx-preview.worker.ts`](../../../src/office/xlsx-preview.worker.ts))
that loads Excelize alone, without IronCalc or the script sandbox. The Worker keeps the workbook open for as long as
the preview is open. Closing the preview or opening another file terminates the Worker, and that is the only way to
free Excelize's memory.

Excelize reads values in their number formats, styles, sizes, merges, frozen panes and links, 50 rows at a time as
the grid shows them ([`xlsx-preview-reader.ts`](../../../src/office/xlsx-preview-reader.ts)). It parses the whole
sheet on its first call, about 1.6 s for 5,000 × 50 cells under Bun, and each cell after that costs microseconds.
Reading in chunks shows the first rows in half the time it takes to read the whole sheet with `GetRows` up front. A
row the file gives no height grows to fit its largest font, as Excel sizes it. Excelize saves no row heights.

Excelize cannot read charts, so the Worker also unzips the file with fflate, under the script tool's 64 MiB ceiling,
and parses the drawings with xmldom ([`xlsx-drawings.ts`](../../../src/office/xlsx-drawings.ts)). Bar, column, line, area,
pie and doughnut charts are drawn as SVG from the values the chart saved, or else from the range it reads, and bars
stack the way the file stacks them. Any other chart, including stacked lines and areas, is a placeholder that names
its type. Outside the grid, a list names every chart and picture for screen readers. The same pass finds what the
banner lists: hidden sheets, conditional formatting, formulas with no saved result, shapes and sparklines.

The limits live in [`xlsxPreviewLimits`](../../../src/office/constants.ts). A file over 2 MiB is refused before a
Worker starts, and Download still works. A sheet shows at most 5,000 rows, 50 columns, 50 charts and pictures,
20,000 chart values across its charts, 50 frozen rows and 10 frozen columns. A cell shows at most 1,000 characters.
The banner says what was cut.

A 2 MiB file can still unzip into millions of cells, and the scan and Excelize must agree on what they read. Two
bounds therefore hold whatever the file claims:

1. Before Excelize opens the file, every part it could parse (every part except pictures) must unzip to at most
   32 MiB in total. The largest ordinary workbook tested under the 2 MiB cap unzips to 11.7 MB.
2. Every worksheet, hidden ones included, is counted the way Excelize fills it in: each row out to its last cell,
   and the sheet out to its last row. A sheet past 500,000 cells (twice what the grid shows), with more than 10,000
   merged ranges, or with a drawing over 2 MiB is reported as too large. A chart may read only from a sheet that
   passed.

A workbook that Excelize could read differently from the scan is refused as damaged. That covers two zip entries
for one part (`\` counts as `/`), a relationship Id used twice, two sheets with the same name, and a sheet list
that differs from Excelize's.

Two runtime limits back these up. A call fails once Excelize's memory passes the script tool's ceiling, and a call
with no answer within a minute stops the Worker. Both report the workbook as too large, not damaged. The minute
starts only after the Worker has loaded Excelize. Loading has its own two minutes, and when they run out the
preview says it couldn't load and suggests checking the connection.

The preview reads relationships and the `<sheet>` tags of `workbook.xml` with a linear scan, and drawings and
charts with xmldom. It does not use the pattern scan in `formula-cache.ts`, which stays with the script
tool.

The grid renders in the app DOM. Cell text is React text. Styles are rebuilt from checked parts
([`cell-style.ts`](../../../src/components/xlsx-preview/cell-style.ts)). Links are styled text with no `href`. A
picture shows only from bytes inside the file, only for raster types, through a `blob:` URL the grid makes.

## Known gaps

- **Blobs are never garbage-collected.** `deleteAttachment` is called from one place: removing a chip from the
  composer before sending. Sign-out, account deletion, and device revocation funnel through `clearLocalData`
  ([`src/lib/cleanup.ts`](../../../src/lib/cleanup.ts)), which wipes the encryption-key store and the app directory but
  not `thunderbolt-files`, so a sent attachment's bytes outlive the chat, and the account.
- **Scanned PDFs have no OCR.** `pdf-to-text` reads only the embedded text layer; the images rung is the fallback,
  which needs a vision model on the other end.
- **Large text attachments still overflow without tools.** The AI SDK path and a tool-less built-in model inline the
  whole file, so a big CSV hits the context-window error there. Truncating instead would yield confidently wrong
  totals.
- **Workspace copies outlive deleted threads.** A thread's workspace, attachment copies included, is not removed when
  the thread is deleted. Deleting or editing the agent removes only the workspaces of threads it ran since the page
  loaded; the rest stay in OPFS until sign-out clears it.
- **Images have no remediation path.** An image has no text transformer and no image transformer, so a rejection
  reports exhausted immediately.

## Source map

| Concern                             | File                                                       |
| ----------------------------------- | ---------------------------------------------------------- |
| Blob store (IndexedDB)              | `src/lib/file-blob-storage.ts`                             |
| Message part + AI SDK hydration     | `src/lib/attachments.ts`, `src/types.ts`                   |
| Transformer registry                | `src/files/transformers/index.ts`                          |
| CSV parsing and TSV output          | `src/files/tabular.ts`                                     |
| Compression                         | `src/files/compress/`                                      |
| Composer intake (picker/drop/paste) | `src/components/chat/chat-prompt-input.tsx`                |
| Remediation ladder                  | `src/components/chat/use-attachment-remediation.ts`        |
| Error classification                | `src/lib/error-utils.ts`                                   |
| Cards, thumbnails, resend controls  | `src/components/chat/file-card.tsx`, `message-bubbles.tsx` |
| Built-in agent delivery             | `src/acp/built-in-conversation.ts`                         |
| ACP delivery                        | `src/acp/acp-adapter.ts`                                   |

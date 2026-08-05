# Visualese — The language of visuals

Visualese is an open-source Chrome extension by Aakanksha Mirdha. Report bugs
and request features in the
[public issue tracker](https://github.com/aakankshamirdha/visualese/issues).

Visualese is a focused Manifest V3 Chrome extension that highlights webpage
images, animated GIFs, and paused video frames, then generates precise
visual-style vocabulary with the user's choice of Chrome's on-device Prompt
API, GPT-5.6 Sol, or Gemini 3.6 Flash.

It has no build step, dependencies, Visualese server, or persistent image
library. Only user settings—API keys, the custom prompt, and selected model—are
stored in the current Chrome profile.

## Install locally

1. Open `chrome://extensions` in desktop Chrome.
2. Turn on **Developer mode**.
3. Click **Load unpacked**.
4. Select this `visualese` folder.
5. Pin Visualese from Chrome's Extensions menu if you want its icon to stay
   visible.

After changing or replacing files in this folder, click **Reload** on Visualese
in `chrome://extensions` before testing it again. Manifest V3 service workers
do not automatically restart merely because their source file changed.

## Use it

1. Open a normal webpage containing images, GIFs, or video.
2. Click the Visualese toolbar icon.
3. Hover an image or GIF—or pause a video and hover its viewport—to highlight
   it.
4. Click the visual to generate a professional analysis. Clicking a GIF
   visibly freezes its current frame while that frame is analyzed. The default
   returns 8–10 technical descriptor phrases.
5. Click the settings icon beside the panel's Close button. Choose exactly one
   model: Chrome Local, GPT, or Gemini. GPT shows its OpenAI API-key field,
   Gemini shows its Gemini API-key field, and Chrome Local requires no key.
   For a cloud model, enter the API key and a passphrase of at least eight
   characters. Optionally add a custom analysis prompt, then click **Save**.
   After a browser restart or Visualese update, enter only the passphrase and
   click **Save** to unlock the encrypted key again.
6. Click another visual to describe it, press Escape to turn Visualese off, or
   click the toolbar icon again.

Clicking a selectable visual while Visualese is active intentionally intercepts
that click, so linked images do not navigate away and paused videos do not
resume while being selected.

## Interface

Visualese uses bundled Inter and JetBrains Mono fonts with a strictly black,
white, and gray interface. Visualese detects the website's global background
theme and automatically uses the inverse theme: dark UI on light websites and
light UI on dark websites. It updates when a site changes theme without
restarting an analysis.

The popup follows shadcn/ui's neutral semantic tokens,
radius scale, focus rings, spacing, and Card, Button, Badge, Field, Input,
Textarea, Switch, Progress, and Dialog composition. These dependency-free
HTML/CSS primitives live inside the extension Shadow DOM so Visualese still has
no compilation step. Fonts load from the extension package rather than a
remote font service. Descriptor pills use JetBrains Mono ExtraLight at weight 200
and render in uppercase without changing the model's underlying response. API-key
and custom-prompt controls live in a dedicated settings view opened from the
header icon beside Close. The font licenses are included at
`assets/INTER-OFL.txt` and `assets/JETBRAINS-MONO-OFL.txt`.

The selected visual appears once in a dedicated preview row above the results.
Whichever model is selected uses the same model-card structure, header
typography, state messaging, spacing, and descriptor-pill layout. The compact
preview is limited to 140 pixels high while preserving the full image and its
aspect ratio. Model names are available from the info button beside each
borderless result group, and a divider separates the image from the results.

## Troubleshooting

Content-script events are written to the webpage DevTools Console with the
prefix `[Visualese]`. Toolbar injection, source-image preparation, and cloud
request events appear in the extension service-worker console with the prefix
`[Visualese:background]`. Cloud request start, completion, latency, and failure
events are included, but API keys and image data are never written to either
log. There is no in-page logs panel.

For a structured snapshot, run this in the webpage DevTools Console:

```js
globalThis.__eyewordSessionVisualDescriber.getDiagnostics()
```

The logs are held in memory only and disappear when the page navigates or
refreshes. They do not contain image pixels or image URLs.

## On-device description support

Visualese uses Chrome's built-in `LanguageModel` Prompt API with image input. On a
supported device, Chrome may download its on-device model the first time the
feature is used. The card shows download progress when Chrome reports it.

Visualese prepares one reusable model session as soon as it is activated. Each
selection clones that warm session instead of creating a new model session. It
also downsizes the full intrinsic image to a maximum edge of 768 pixels and
requests only the technical descriptor tags first. Detailed categories run as
a separate, optional request so the first useful result appears sooner.

The descriptor profile is written for professional visual practitioners. It
uses evidence-based vocabulary from graphic design, motion design,
cinematography, color, optics, and film photography. Unqualified generic labels
such as “minimalist,” “abstract,” “modern,” or “beautiful” are rejected rather
than displayed.

Visualese reads the selected `<img>` element's `currentSrc` (or `src`), decodes
the full intrinsic bitmap, and proportionally scales the entire image to a
maximum 768-pixel edge. It never substitutes a visible-viewport screenshot or
crop. The temporary JPEG is used by Chrome's local model and, only when a cloud
model is configured, sent directly to that provider. It is not saved.

When the image lives on a different origin, Chrome asks for access to that
specific image host on first use. This access is declared as optional rather
than permanent. Visualese fetches without page cookies, so protected or
cookie-only image sources fail with an explicit message instead of silently
analyzing a crop.

If the API or model is unavailable, the card shows an explicit unsupported
message. Visualese never sends the image to its own server.

Current Prompt API requirements and availability are documented at:

https://developer.chrome.com/docs/ai/prompt-api

## Cloud comparisons

The two optional comparison providers use deliberately latency-focused
settings:

- **GPT-5.6 Sol:** Responses API, `reasoning.effort: "none"`, low image detail,
  low text verbosity, and a strict JSON Schema response.
- **Gemini 3.6 Flash:** `thinkingLevel: "minimal"` and a structured JSON
  response.

In default mode, the selected model receives the professional system
instruction and Visualese's descriptor directions. In custom mode, the user's
prompt is the only prompt text sent to the selected model: Visualese adds no system
instruction, prefix, suffix, count rule, or phrase-length rule. The structured
response schema remains an API-level formatting constraint so results can be
shown as the same descriptor pills. A selected cloud model receives the
full-image 768-pixel JPEG.

API keys are entered inside Visualese's closed Shadow DOM. A passphrase-derived
key encrypts them with AES-GCM before the ciphertext is written to
`chrome.storage.local`; the passphrase is never stored. After unlock, plaintext
keys remain only in Chrome's in-memory `chrome.storage.session` area so the
service worker can use them without repeatedly asking during the same browser
session. Browser restart, extension reload, or extension update locks the keys
again. Enter the passphrase once to unlock them; the API keys do not need to be
re-entered. Keys are never written to IndexedDB, web-page local storage, the
page DOM outside the closed Shadow DOM, or logs.

The settings menu has a single-choice model selector for Chrome Local, GPT,
and Gemini. Only the selected model appears in the result panel or receives an
analysis request. The selection uses the same `chrome.storage.local` settings
store and survives extension reloads and updates. Changing it removes the
previous model's result immediately; any late result is ignored.

The optional custom prompt is also stored in `chrome.storage.local`, survives
Visualese updates, and appears in the interaction log as part of the exact prompt
sent for analysis. It replaces Visualese's default count and phrase-length
directions and the professional system instruction. Visualese does not add any
prompt text around it. A permissive structured-output schema supports between
1 and 20 descriptor pills without changing the prompt itself.

The extension requests network access only to:

- `https://api.openai.com/*`
- `https://generativelanguage.googleapis.com/*`

It can additionally request optional, per-origin access to the host serving a
selected full-size image. Chrome presents that access request when needed.

Cloud analysis sends the selected image to the corresponding provider and may
incur API charges. The provider's own data controls and terms apply.

Create or manage keys at:

- OpenAI: https://platform.openai.com/api-keys
- Gemini: https://aistudio.google.com/app/apikey

If key setup says Chrome is running an older service worker, open
`chrome://extensions`, click **Reload** on Visualese, refresh the webpage, and
activate Visualese again.

## Selection behavior

- Visualese does not bookmark or save selected images.
- GIF `<img>` elements are visually frozen on their current frame when
  selected. The frozen frame is sent to the selected model, then the GIF
  resumes when the panel closes, Visualese turns off, or another visual is
  selected.
- Paused HTML video viewports are selectable; the visible current frame is
  captured and analyzed. Playing videos are ignored.
- Selecting another image replaces the current description.
- Re-clicking an image analyzes it again.
- Once opened, the panel remains fixed at the same browser coordinates while
  the webpage scrolls. It moves only when the user drags the Visualese title bar;
  dragging is constrained to the visible viewport.
- The warm model session is retained while the current document remains open.
- Keyboard, text-input, focus, pointer, and clipboard events originating in
  Visualese's panel are stopped before they can trigger shortcuts or interactions
  on the underlying webpage.
- Cloud API keys persist in the current Chrome profile; results remain
  page-session-only.
- Exactly one of Chrome Local, GPT, or Gemini can be selected in settings; the
  choice persists in the current Chrome profile.
- The optional custom prompt persists with the keys and applies to local and
  cloud analyses.
- Refreshing or navigating clears the interface and results, while configured
  keys remain until the user clicks **Clear** or removes Visualese.

## MVP limitations

- Ordinary HTML `<img>`, `.gif`/`data:image/gif` images, and paused `<video>`
  elements are supported. GIFs served behind URLs that do not expose a GIF
  extension or format parameter may be treated as ordinary images.
- CSS background images, standalone SVGs, and canvases are ignored.
- Browser-internal pages such as `chrome://extensions` do not permit content
  script injection.
- Blob URLs, protected/cookie-only image sources, files over 25 MB, and some
  unsupported image formats cannot be prepared. For cross-origin video,
  Visualese can fall back to cropping the visible paused viewport from the
  current tab.
- GPT and Gemini require the user's corresponding API key; Chrome Local does
  not require an API key.
- There is no saving, export, search, Figma integration, Notion integration, or
  synchronization.

## Open-source development

Visualese is released under the [MIT License](LICENSE). Font licenses and
notices are included in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Please read [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and
[PRIVACY.md](PRIVACY.md) before contributing behavior that affects permissions
or data handling.

## Regression tests and release package

Run the complete test set after every change:

```sh
npm test
npm run release:check
npm run release:zip
```

The suite has no package dependencies. It performs static permission and
privacy checks, launches the installed desktop Chrome in headless mode, and
tests the real content script against a deterministic local fixture.

Covered browser behaviors include:

- Hover highlighting without analysis
- Full intrinsic source-image decoding to an image `Blob`
- Reusable model-session warm-up and per-selection cloning
- 768-pixel analysis-image downscaling
- Default 8–10 technical-tag rendering plus custom 1–20-pill output control
- Mutually exclusive Chrome Local, GPT, and Gemini model selection
- Conditional API-key fields for only the selected cloud model
- Persistent model choice that suppresses unselected requests and sections
- Cloud request shape, fast-mode parameters, and API-key log redaction
- GIF frame freezing, visible-frame capture fallback, analysis, and resume
  cleanup
- Model-download progress
- Visible stage reporting and copyable interaction logs
- Slow full-image preparation visibility and image/model timeouts
- Replacing the current selection without caching or bookmarking
- Toggle and Escape cleanup
- Unsupported Prompt API handling
- Source-image failure handling without extension-console errors
- Cancellation so an older result cannot overwrite a newer selection

The release ZIP is written to `dist/visualese-<version>.zip` with
`manifest.json` at its root. Store listing copy, privacy-form answers, reviewer
instructions, and the publisher checklist are in [`docs/`](docs/).

Set `CHROME_BIN` to a Chrome executable if it is not installed at the standard
macOS location.

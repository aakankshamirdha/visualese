(() => {
  "use strict";

  const BUILD_VERSION = "1.0.1";
  const DESCRIPTOR_PROFILE = "professional-visual-analysis-v2";
  const PANEL_MAX_WIDTH = 400;
  const PREVIEW_MAX_HEIGHT = 140;
  const IMAGE_PREP_TIMEOUT_MS = 15000;
  const PROMPT_TIMEOUT_MS = 90000;
  const CLOUD_PROMPT_TIMEOUT_MS = 45000;
  const MAX_LOG_ENTRIES = 120;
  const INSTANCE_KEY = "__eyewordSessionVisualDescriber";
  const CLOUD_PROVIDERS = {
    openai: {
      name: "GPT-5.6 Sol"
    },
    gemini: {
      name: "Gemini 3.6 Flash"
    }
  };
  const existingInstance = globalThis[INSTANCE_KEY];

  if (existingInstance?.version === BUILD_VERSION) {
    existingInstance.toggle();
    return;
  }

  if (existingInstance) {
    try {
      if (existingInstance.destroy) {
        existingInstance.destroy();
      } else {
        existingInstance.deactivate?.();
      }
    } catch {
      // An orphaned script from a reloaded extension may no longer be callable.
    }
  }

  document.getElementById("eyeword-session-root")?.remove();
  document.getElementById("eyeword-session-page-style")?.remove();

  const ACTIVE_CLASS = "eyeword-session-active";

  const state = {
    active: false,
    hoveredImage: null,
    hoverSuppressedImage: null,
    selectedImage: null,
    requestId: 0,
    abortController: null,
    session: null,
    baseSession: null,
    baseSessionPromise: null,
    customBaseSession: null,
    customBaseSessionPromise: null,
    modelStatus: "idle",
    modelDownloadProgress: null,
    selectedImageBlob: null,
    selectedImageDataUrl: null,
    frozenGif: null,
    frozenGifBlobPromise: null,
    fastDescriptors: null,
    localMarkup: "",
    apiKeyConfigured: {
      openai: false,
      gemini: false
    },
    apiKeysLocked: false,
    apiKeysNeedMigration: false,
    modelOutputs: {
      local: false,
      openai: true,
      gemini: false
    },
    customPrompt: "",
    currentAnalysisPrompt: "",
    currentAnalysisSystemPrompt: "",
    currentResponseSchema: null,
    currentAnalysisUsesCustomPrompt: false,
    panelPosition: null,
    panelDrag: null,
    settingsOpen: false,
    keySettingsError: "",
    showMainSetup: true,
    firstRunSetupError: "",
    cloudResults: {
      openai: {
        status: "needs-key",
        descriptors: null,
        error: "",
        elapsedMs: null
      },
      gemini: {
        status: "needs-key",
        descriptors: null,
        error: "",
        elapsedMs: null
      }
    },
    hoverFrame: 0,
    selectedFrame: 0,
    toastTimer: 0,
    activationToastVisible: false,
    slowNoticeTimer: 0,
    startedAt: performance.now(),
    logSequence: 0,
    logs: [],
    currentStage: "Loading",
    pageTheme: null,
    extensionTheme: null,
    themeSource: null,
    themeObserver: null,
    themeTimer: 0,
    themeMediaQuery: null,
    themeMediaHandler: null,
    destroyed: false
  };

  const modelOptions = {
    expectedInputs: [
      { type: "text", languages: ["en"] },
      { type: "image" }
    ],
    expectedOutputs: [{ type: "text", languages: ["en"] }]
  };

  const fastResponseSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      keywords: {
        type: "array",
        minItems: 8,
        maxItems: 10,
        items: { type: "string" }
      },
      colors: {
        type: "array",
        minItems: 1,
        maxItems: 6,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            name: { type: "string" },
            hex: { type: "string" }
          },
          required: ["name", "hex"]
        }
      }
    },
    required: ["keywords", "colors"]
  };

  const customResponseSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      keywords: {
        type: "array",
        minItems: 1,
        maxItems: 20,
        items: { type: "string" }
      },
      colors: {
        type: "array",
        minItems: 1,
        maxItems: 6,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            name: { type: "string" },
            hex: { type: "string" }
          },
          required: ["name", "hex"]
        }
      }
    },
    required: ["keywords", "colors"]
  };

  const systemPrompt = `
You are a senior visual analyst with the combined vocabulary of a graphic
designer, motion designer, cinematographer, colorist, and film photographer.

Analyze only visible evidence. Name the specific visual mechanism, relationship,
or production characteristic that makes each observation true. Use established
technical language from composition, grid systems, typography, optics, camera
position, focal behavior, exposure, lighting ratios, color science, tonal
distribution, photographic process, surface treatment, motion language, and
art direction whenever that evidence is actually present.

Never use an unqualified generic label such as minimalist, abstract, modern,
contemporary, cinematic, moody, beautiful, artistic, creative, clean, simple,
cool, nice, or dramatic. Replace it with the observable construction: for
example, negative-space dominance, nonobjective geometric reduction, low-key
tonal compression, hard-edged figure-ground separation, or directional motion
smear.

Do not invent a camera, lens, film stock, production method, artist, brand,
location, or provenance. When a capture or process characteristic is only
suggested, qualify it as apparent, simulated, or "-like". Keep phrases compact
but technically complete. Return only the requested structured result.
  `.trim();

  const fastPrompt = `
Return only eight to ten precise descriptor phrases, normally 2–6 words each.

The descriptor set must span at least four relevant disciplines, such as
composition and spatial organization; hue, chroma, value, and color contrast;
lighting direction and quality; optics, focus, perspective, and camera angle;
surface or photographic process; temporal or motion cues; typography, grid, or
graphic hierarchy; and art direction.

Every descriptor must be specific enough to teach a practicing visual designer
something useful. Do not provide broad genre labels or subjective praise, and
do not include a summary or explain the phrases.

Separately identify one to six dominant or structurally important colors. Give
each a precise visual color name and its closest sRGB hexadecimal value in
#RRGGBB form. Ignore tiny incidental colors and UI overlays.
  `.trim();

  function buildAnalysisPrompt() {
    return state.customPrompt.trim() ? state.customPrompt : fastPrompt;
  }

  function buildAnalysisSystemPrompt() {
    return state.customPrompt.trim() ? "" : systemPrompt;
  }

  function buildAnalysisResponseSchema() {
    return state.customPrompt.trim()
      ? customResponseSchema
      : fastResponseSchema;
  }

  const pageStyle = document.createElement("style");
  pageStyle.id = "eyeword-session-page-style";
  pageStyle.dataset.eyewordVersion = BUILD_VERSION;
  pageStyle.textContent = `
    html.${ACTIVE_CLASS} img,
    html.${ACTIVE_CLASS} video {
      cursor: crosshair !important;
    }

  `;
  (document.head || document.documentElement).append(pageStyle);

  const host = document.createElement("div");
  host.id = "eyeword-session-root";
  host.dataset.eyewordVersion = BUILD_VERSION;
  host.setAttribute("aria-hidden", "false");
  Object.assign(host.style, {
    all: "initial",
    position: "fixed",
    inset: "0",
    zIndex: "2147483647",
    pointerEvents: "none",
    display: "none"
  });
  document.documentElement.append(host);

  const shadow = host.attachShadow({
    mode: globalThis.__eyewordTest ? "open" : "closed"
  });
  const interFontUrl = chrome.runtime.getURL(
    "assets/inter-latin-400-800.woff2"
  );
  const jetBrainsMonoFontUrl = chrome.runtime.getURL(
    "assets/jetbrains-mono-extra-light.woff2"
  );
  const playwriteNoFontUrl = chrome.runtime.getURL(
    "assets/playwrite-no-variable.woff2"
  );
  shadow.innerHTML = `
    <style>
      @font-face {
        font-family: "Eyeword Inter";
        font-style: normal;
        font-weight: 400 800;
        font-display: swap;
        src: url("${interFontUrl}") format("woff2");
      }

      @font-face {
        font-family: "Visualese JetBrains Mono";
        font-style: normal;
        font-weight: 200;
        font-display: swap;
        src: url("${jetBrainsMonoFontUrl}") format("woff2");
      }

      @font-face {
        font-family: "Playwrite NO";
        font-style: normal;
        font-weight: 100 400;
        font-display: swap;
        src: url("${playwriteNoFontUrl}") format("woff2");
      }

      :host {
        --radius: 10px;
        --radius-sm: 6px;
        --radius-md: 8px;
        --radius-lg: 10px;
        --radius-xl: 14px;
        font-family: "Eyeword Inter", Arial, sans-serif;
        color: var(--foreground);
      }

      :host([data-eyeword-theme="light"]) {
        --background: #ffffff;
        --foreground: #171717;
        --card: #ffffff;
        --card-foreground: #171717;
        --popover: #ffffff;
        --popover-foreground: #171717;
        --primary: #171717;
        --primary-foreground: #fafafa;
        --secondary: #f5f5f5;
        --secondary-foreground: #262626;
        --muted: #f5f5f5;
        --muted-foreground: #737373;
        --accent: #f5f5f5;
        --accent-foreground: #262626;
        --border: #e5e5e5;
        --input: #e5e5e5;
        --ring: #a3a3a3;
        --heading-foreground: #171717;
        --subtitle-foreground: #a3a3a3;
        --text-foreground: #737373;
        --primary-hover: #262626;
        --descriptor-foreground: rgba(38, 38, 38, 0.8);
        --hover-label-foreground: rgba(23, 23, 23, 0.8);
        --prompt-foreground: rgba(23, 23, 23, 0.8);
        --activation-toast-foreground: rgba(23, 23, 23, 0.8);
        --loading-sheen-base: #737373;
        --loading-sheen-highlight: #171717;
        --swatch-outline: rgba(0, 0, 0, 0.18);
        --eyeword-highlight: #fafafa;
        --eyeword-highlight-ring: rgba(23, 23, 23, 0.9);
        color-scheme: light;
      }

      :host([data-eyeword-theme="dark"]) {
        --background: #0a0a0a;
        --foreground: rgba(255, 255, 255, 0.5);
        --card: #0a0a0a;
        --card-foreground: rgba(255, 255, 255, 0.5);
        --popover: #0a0a0a;
        --popover-foreground: rgba(255, 255, 255, 0.5);
        --primary: #fafafa;
        --primary-foreground: #171717;
        --secondary: #262626;
        --secondary-foreground: rgba(255, 255, 255, 0.5);
        --muted: #262626;
        --muted-foreground: rgba(255, 255, 255, 0.5);
        --accent: #262626;
        --accent-foreground: rgba(255, 255, 255, 0.9);
        --border: #262626;
        --input: #404040;
        --ring: #737373;
        --heading-foreground: rgba(255, 255, 255, 0.9);
        --subtitle-foreground: #a3a3a3;
        --text-foreground: rgba(255, 255, 255, 0.5);
        --primary-hover: #e5e5e5;
        --descriptor-foreground: rgba(250, 250, 250, 0.8);
        --hover-label-foreground: rgba(255, 255, 255, 0.8);
        --prompt-foreground: rgba(255, 255, 255, 0.8);
        --activation-toast-foreground: rgba(255, 255, 255, 0.8);
        --loading-sheen-base: #737373;
        --loading-sheen-highlight: #fafafa;
        --swatch-outline: rgba(255, 255, 255, 0.05);
        --eyeword-highlight: #171717;
        --eyeword-highlight-ring: rgba(250, 250, 250, 0.9);
        color-scheme: dark;
      }

      * {
        box-sizing: border-box;
        font-family: "Eyeword Inter", Arial, sans-serif;
      }

      button:not(:disabled),
      [role="button"]:not(:disabled) {
        cursor: pointer;
      }

      button,
      input,
      textarea {
        font: inherit;
      }

      .hover-outline,
      .selected-outline {
        position: fixed;
        display: none;
        border: 2px solid var(--eyeword-highlight);
        border-radius: var(--radius-sm);
        box-shadow:
          0 0 0 2px var(--eyeword-highlight-ring),
          0 4px 12px rgba(0, 0, 0, 0.12);
        pointer-events: none;
        transition:
          left 70ms ease,
          top 70ms ease,
          width 70ms ease,
          height 70ms ease;
      }

      .hover-label {
        position: fixed;
        display: none;
        max-width: 280px;
        padding: 6px 10px;
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        background: var(--popover);
        color: var(--hover-label-foreground);
        box-shadow:
          0 10px 15px -3px rgba(0, 0, 0, 0.1),
          0 4px 6px -4px rgba(0, 0, 0, 0.1);
        font-family: "Visualese JetBrains Mono", monospace;
        font-size: 10px;
        font-weight: 200;
        line-height: 1.4;
        text-transform: uppercase;
        pointer-events: none;
      }

      .gif-freeze {
        position: fixed;
        display: none;
        margin: 0;
        padding: 0;
        border: 0;
        background: transparent;
        pointer-events: none;
      }

      .panel {
        position: fixed;
        display: none;
        width: min(${PANEL_MAX_WIDTH}px, calc(100vw - 24px));
        max-height: min(680px, calc(100vh - 64px));
        overflow-x: hidden;
        overflow-y: auto;
        border: 1px solid var(--border);
        border-radius: var(--radius-xl);
        background: var(--background);
        box-shadow:
          0 20px 25px -5px rgba(0, 0, 0, 0.1),
          0 8px 10px -6px rgba(0, 0, 0, 0.1);
        color: var(--foreground);
        pointer-events: auto;
        overscroll-behavior: contain;
      }

      .panel-header {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 8px 8px 8px 14px;
        border-bottom: 1px solid var(--border);
        background: var(--card);
        cursor: grab;
        touch-action: none;
        user-select: none;
      }

      .panel[data-dragging="true"] .panel-header {
        cursor: grabbing;
      }

      .identity {
        display: flex;
        min-width: 0;
        flex: 1;
        flex-wrap: nowrap;
        align-items: baseline;
        gap: 6px;
      }

      .name {
        margin: 0;
        padding: 0;
        flex: 0 0 auto;
        border: 0;
        background: transparent;
        color: var(--heading-foreground);
        font-family: "Playwrite NO", cursive;
        font-optical-sizing: auto;
        font-size: 13px;
        font-weight: 400;
        font-style: normal;
        line-height: 1.3;
        text-align: left;
      }

      .name:focus-visible {
        border-radius: 2px;
        outline: 2px solid var(--ring);
        outline-offset: 3px;
      }

      .identity-separator {
        flex: 0 0 auto;
        color: var(--text-foreground);
        font-family: "Eyeword Inter", Arial, sans-serif;
        font-size: 12px;
        font-weight: 400;
        line-height: 1;
      }

      .status {
        min-width: 0;
        margin-top: 0;
        overflow: hidden;
        color: var(--subtitle-foreground);
        font-family: "Playwrite NO", cursive;
        font-optical-sizing: auto;
        font-size: 11px;
        font-weight: 400;
        font-style: normal;
        line-height: 1.3;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .settings-toggle,
      .close {
        display: grid;
        width: 32px;
        height: 32px;
        padding: 0;
        place-items: center;
        border: 1px solid transparent;
        border-radius: var(--radius-md);
        background: transparent;
        color: var(--muted-foreground);
        font-size: 18px;
        line-height: 1;
      }

      .header-actions {
        display: flex;
        flex: 0 0 auto;
        align-items: center;
        gap: 2px;
      }

      .settings-toggle svg,
      .close svg {
        width: 17px;
        height: 17px;
        fill: none;
        stroke: currentColor;
        stroke-linecap: round;
        stroke-linejoin: round;
        stroke-width: 1.8;
      }

      .settings-toggle:hover,
      .settings-toggle:focus-visible,
      .settings-toggle[aria-expanded="true"],
      .close:hover,
      .close:focus-visible {
        background: var(--accent);
        color: var(--accent-foreground);
        outline: 2px solid transparent;
      }

      .body {
        padding: 16px;
      }

      .settings-view {
        display: none;
        padding: 16px;
      }

      .settings-view[data-open="true"] {
        display: block;
      }

      .selected-preview {
        display: flex;
        width: min(100%, var(--eyeword-preview-width, 100%));
        margin-bottom: 0;
        align-items: flex-start;
        justify-content: flex-start;
        overflow: hidden;
        border: 1px solid var(--border);
        border-radius: var(--radius-lg);
        background: var(--muted);
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.03);
      }

      .selected-preview .thumbnail {
        width: 100%;
        max-width: 100%;
        height: auto;
        max-height: ${PREVIEW_MAX_HEIGHT}px;
        aspect-ratio: auto;
        border: 0;
        border-radius: 0;
        background: var(--muted);
        object-fit: contain;
      }

      .visual {
        display: grid;
        grid-template-columns: 64px minmax(0, 1fr);
        gap: 14px;
        align-items: start;
      }

      .thumbnail {
        display: block;
        width: 64px;
        height: 64px;
        border: 1px solid var(--border);
        border-radius: var(--radius-lg);
        background: var(--muted);
        object-fit: cover;
      }

      .eyebrow {
        margin: 1px 0 6px;
        color: var(--muted-foreground);
        font-size: 12px;
        font-weight: 500;
        line-height: 1.4;
      }

      .summary {
        margin: 0;
        color: var(--foreground);
        font-size: 14px;
        font-weight: 500;
        line-height: 1.5;
      }

      .message {
        margin: 14px 0 0;
        padding: 12px 14px;
        border: 1px solid var(--border);
        border-radius: var(--radius-lg);
        background: var(--muted);
        color: var(--muted-foreground);
        font-size: 13px;
        line-height: 1.5;
      }

      .message.warning {
        border-color: var(--border);
        background: var(--secondary);
        color: var(--secondary-foreground);
      }

      .progress {
        height: 4px;
        margin-top: 12px;
        overflow: hidden;
        border-radius: 999px;
        background: var(--secondary);
      }

      .progress > span {
        display: block;
        width: 12%;
        height: 100%;
        border-radius: inherit;
        background: var(--primary);
        transition: width 180ms ease;
      }

      .loading-dots::after {
        content: "";
        animation: dots 1.2s steps(4, end) infinite;
      }

      .loading-sheen {
        display: inline-block;
        background: linear-gradient(
          110deg,
          var(--loading-sheen-base) 0%,
          var(--loading-sheen-base) 38%,
          var(--loading-sheen-highlight) 50%,
          var(--loading-sheen-base) 62%,
          var(--loading-sheen-base) 100%
        );
        background-position: 100% 0;
        background-size: 250% 100%;
        background-clip: text;
        color: var(--loading-sheen-base);
        -webkit-background-clip: text;
        -webkit-text-fill-color: transparent;
        animation: loading-sheen 1.4s ease-in-out infinite;
      }

      @keyframes loading-sheen {
        from { background-position: 100% 0; }
        to { background-position: -100% 0; }
      }

      @keyframes dots {
        0% { content: ""; }
        25% { content: "."; }
        50% { content: ".."; }
        75%, 100% { content: "..."; }
      }

      .chips {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin-top: 6px;
      }

      .chip,
      .provider-chip,
      .color-item {
        max-width: 100%;
        padding: 4px 9px;
        border: 1px solid transparent;
        border-radius: var(--radius-md);
        background: var(--secondary);
        color: var(--descriptor-foreground);
        font-family: "Visualese JetBrains Mono", monospace;
        font-size: 11px;
        font-weight: 200;
        line-height: 1.35;
        overflow-wrap: anywhere;
        text-transform: uppercase;
      }

      .key-settings {
        margin: 0;
        color: var(--text-foreground);
      }

      .key-settings-body {
        display: grid;
        gap: 18px;
      }

      .first-run-setup {
        display: grid;
        gap: 18px;
        color: var(--text-foreground);
      }

      .first-run-key-row[hidden] {
        display: none;
      }

      .model-output-settings {
        display: grid;
        gap: 10px;
        margin: 0;
        padding: 0;
        border: 0;
      }

      .model-output-title {
        padding: 0;
        color: var(--heading-foreground);
        font-size: 10px;
        font-weight: 500;
        line-height: 1.4;
      }

      .model-toggle-group {
        display: inline-grid;
        width: fit-content;
        max-width: 100%;
        grid-template-columns: repeat(2, 104px);
        gap: 3px;
        padding: 3px;
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        background: var(--muted);
      }

      .model-toggle-item {
        position: relative;
        display: flex;
        min-width: 0;
        height: 34px;
        align-items: center;
        justify-content: center;
        border-radius: var(--radius-sm);
        cursor: pointer;
      }

      .model-toggle-input {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        margin: 0;
        opacity: 0;
        cursor: pointer;
      }

      .model-toggle-label {
        display: flex;
        width: 100%;
        height: 100%;
        min-width: 0;
        align-items: center;
        justify-content: center;
        padding: 0 8px;
        border-radius: inherit;
        color: var(--muted-foreground);
        font-size: 12px;
        font-weight: 500;
        line-height: 1.35;
        pointer-events: none;
        transition:
          background 150ms ease,
          color 150ms ease,
          box-shadow 150ms ease;
        white-space: nowrap;
      }

      .model-toggle-input:checked + .model-toggle-label {
        background: var(--primary);
        color: var(--primary-foreground);
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
      }

      .model-toggle-input:focus-visible + .model-toggle-label {
        outline: 2px solid var(--ring);
        outline-offset: 2px;
      }

      .key-row {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        align-items: end;
        gap: 6px 8px;
      }

      .key-label {
        grid-column: 1 / -1;
        color: var(--heading-foreground);
        font-size: 10px;
        font-weight: 500;
        line-height: 1.4;
      }

      .key-input {
        grid-column: 1;
        min-width: 0;
        height: 36px;
        padding: 0 11px;
        border: 1px solid var(--input);
        border-radius: var(--radius-md);
        background: var(--background);
        color: var(--foreground);
        font-size: 13px;
        line-height: 1;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.03);
      }

      .key-input::placeholder,
      .prompt-input::placeholder {
        color: var(--muted-foreground);
      }

      .passphrase-input {
        grid-column: 1 / -1;
      }

      .passphrase-actions {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }

      .key-forget {
        min-height: 32px;
        padding: 0 10px;
        border: 0;
        background: transparent;
        color: var(--muted-foreground);
        font: inherit;
        font-size: 11px;
        cursor: pointer;
      }

      .key-forget:hover {
        color: var(--heading-foreground);
      }

      .cloud-disclosure {
        grid-column: 1 / -1;
        margin: 0;
        color: var(--muted-foreground);
        font-size: 11px;
        line-height: 1.45;
      }

      .key-input:focus-visible,
      .prompt-input:focus-visible {
        border-color: var(--ring);
        outline: 2px solid var(--ring);
        outline-offset: -1px;
      }

      .prompt-setting {
        display: grid;
        gap: 7px;
        padding-top: 18px;
        border-top: 1px solid var(--border);
      }

      .prompt-label {
        color: var(--heading-foreground);
        font-size: 10px;
        font-weight: 500;
        line-height: 1.4;
      }

      .model-output-title,
      .key-label,
      .passphrase-label,
      .prompt-label {
        font-family: "Visualese JetBrains Mono", monospace;
        text-transform: uppercase;
      }

      .prompt-input {
        width: 100%;
        min-height: 112px;
        resize: vertical;
        padding: 10px 11px;
        border: 1px solid var(--input);
        border-radius: var(--radius-md);
        background: var(--background);
        color: var(--prompt-foreground);
        font-size: 13px;
        line-height: 1.5;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.03);
      }

      .key-clear {
        grid-column: 2;
        display: grid;
        width: 36px;
        height: 36px;
        padding: 0;
        place-items: center;
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        background: var(--background);
        color: var(--foreground);
      }

      .key-clear:hover,
      .key-clear:focus-visible {
        background: var(--accent);
        outline: none;
      }

      .key-clear-icon {
        width: 16px;
        height: 16px;
        fill: none;
        stroke: currentColor;
        stroke-linecap: round;
        stroke-linejoin: round;
        stroke-width: 1.8;
      }

      .key-save {
        justify-self: end;
        height: 32px;
        padding: 0 12px;
        border: 1px solid var(--primary);
        border-radius: var(--radius-md);
        background: var(--primary);
        color: var(--primary-foreground);
        font-size: 12px;
        font-weight: 500;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
      }

      .key-save:hover,
      .key-save:focus-visible {
        background: var(--primary-hover);
        outline: 2px solid var(--ring);
        outline-offset: 2px;
      }

      .settings-footer {
        display: flex;
        align-items: flex-start;
        justify-content: flex-end;
        gap: 16px;
        padding-top: 18px;
      }

      .key-error {
        margin: 0;
        padding: 10px 12px;
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        background: var(--muted);
        color: var(--foreground);
        font-size: 12px;
        font-weight: 500;
        line-height: 1.5;
      }

      .provider-list {
        display: grid;
        gap: 0;
        margin-top: 0;
      }

      .provider-divider {
        width: 100%;
        height: 1px;
        margin: 16px 0;
        border: 0;
        background: var(--border);
      }

      .provider-card {
        position: relative;
        min-width: 0;
        max-width: 100%;
        overflow: visible;
        padding: 0 30px 0 0;
        border: 0;
        border-radius: 0;
        background: transparent;
        color: var(--card-foreground);
        box-shadow: none;
      }

      .provider-header {
        position: absolute;
        top: 0;
        right: 0;
        z-index: 2;
      }

      .provider-info {
        position: relative;
        display: grid;
        width: 24px;
        height: 24px;
        padding: 0;
        place-items: center;
        border: 1px solid var(--border);
        border-radius: 999px;
        background: var(--background);
        color: var(--muted-foreground);
      }

      .provider-info:hover,
      .provider-info:focus-visible {
        background: var(--accent);
        color: var(--accent-foreground);
        outline: 2px solid var(--ring);
        outline-offset: 2px;
      }

      .provider-info svg {
        width: 14px;
        height: 14px;
        fill: none;
        stroke: currentColor;
        stroke-linecap: round;
        stroke-linejoin: round;
        stroke-width: 1.8;
      }

      .provider-tooltip {
        position: absolute;
        right: 0;
        bottom: calc(100% + 7px);
        width: max-content;
        max-width: 220px;
        padding: 6px 8px;
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        background: var(--popover);
        color: var(--heading-foreground);
        box-shadow: 0 8px 20px rgba(0, 0, 0, 0.18);
        font-size: 11px;
        font-weight: 500;
        line-height: 1.3;
        opacity: 0;
        pointer-events: none;
        transform: translateY(2px);
        transition:
          opacity 120ms ease,
          transform 120ms ease;
        white-space: nowrap;
      }

      .provider-info:hover .provider-tooltip,
      .provider-info:focus-visible .provider-tooltip {
        opacity: 1;
        transform: translateY(0);
      }

      .results-divider {
        width: 100%;
        height: 1px;
        margin: 14px 0;
        border: 0;
        background: var(--border);
      }

      .provider-state {
        margin: 0;
        color: var(--muted-foreground);
        font-size: 13px;
        line-height: 1.5;
      }

      .provider-state.error {
        color: var(--foreground);
        font-weight: 500;
      }

      .provider-run {
        min-width: 56px;
        height: 34px;
        margin-top: 10px;
        padding: 0 12px;
        border: 1px solid var(--primary);
        border-radius: var(--radius-md);
        background: var(--primary);
        color: var(--primary-foreground);
        font-size: 12px;
        font-weight: 500;
      }

      .provider-run:hover {
        background: var(--primary-hover);
      }

      .provider-chips {
        display: flex;
        min-width: 0;
        max-width: 100%;
        flex-wrap: wrap;
        gap: 6px;
        margin-top: 0;
      }

      .provider-card .chips {
        margin-top: 0;
      }

      .provider-chip {
        min-width: 0;
      }

      .color-palette {
        margin-top: 6px;
      }

      .color-palette-items {
        display: flex;
        min-width: 0;
        flex-wrap: wrap;
        gap: 6px;
      }

      .color-item {
        display: inline-flex;
        min-width: 0;
        align-items: center;
        gap: 6px;
      }

      .color-name {
        font-family: "Visualese JetBrains Mono", monospace;
        overflow-wrap: anywhere;
      }

      .color-swatch {
        flex: 0 0 auto;
        width: 15px;
        height: 15px;
        border: 1px solid var(--border);
        border-radius: 999px;
        background: var(--visualese-swatch);
        box-shadow: 0 0 0 1px var(--swatch-outline);
      }

      .toast {
        position: fixed;
        left: 20px;
        bottom: 20px;
        display: none;
        align-items: center;
        gap: 8px;
        padding: 9px 13px;
        border: 1px solid var(--border);
        border-radius: 999px;
        background: var(--popover);
        box-shadow: 0 10px 32px rgba(0, 0, 0, 0.24);
        color: var(--popover-foreground);
        font-family: "Visualese JetBrains Mono", monospace;
        font-size: 12px;
        font-weight: 200;
        line-height: 1.2;
        pointer-events: none;
      }

      .toast-ready-dot {
        flex: 0 0 auto;
        width: 7px;
        height: 7px;
        border-radius: 999px;
        background: #22c55e;
        box-shadow: 0 0 0 2px rgba(34, 197, 94, 0.18);
      }

      .toast[data-activation="true"] {
        color: var(--activation-toast-foreground);
      }

      @media (max-width: 520px) {
        .settings-footer {
          align-items: stretch;
          flex-direction: column;
        }

        .key-save {
          justify-self: stretch;
          width: 100%;
        }
      }

      @media (prefers-reduced-motion: reduce) {
        .hover-outline,
        .selected-outline,
        .progress > span,
        .model-toggle-label {
          transition: none;
        }

        .loading-dots::after {
          animation: none;
          content: "…";
        }

        .loading-sheen {
          animation: none;
          background-position: 50% 0;
        }
      }
    </style>

    <div class="selected-outline" aria-hidden="true"></div>
    <div class="hover-outline" aria-hidden="true"></div>
    <div class="hover-label" aria-hidden="true">Click to describe</div>
    <canvas class="gif-freeze" aria-hidden="true"></canvas>

    <section
      class="panel"
      role="dialog"
      aria-label="Image style description"
      data-slot="dialog-content"
    >
      <header class="panel-header" data-slot="dialog-header">
        <div class="identity">
          <button
            class="name"
            type="button"
            aria-label="Back to main view"
            data-slot="dialog-title"
          >Visualese</button>
          <span class="identity-separator" aria-hidden="true">•</span>
          <div class="status" data-slot="dialog-description">the language of visuals</div>
        </div>
        <div class="header-actions">
          <button
            class="settings-toggle"
            type="button"
            aria-label="Open settings"
            aria-expanded="false"
            data-slot="button"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 6h16M4 12h16M4 18h16"></path>
              <circle cx="9" cy="6" r="2"></circle>
              <circle cx="15" cy="12" r="2"></circle>
              <circle cx="7" cy="18" r="2"></circle>
            </svg>
          </button>
          <button
            class="close"
            type="button"
            aria-label="Close description"
            data-slot="button"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18"></path>
            </svg>
          </button>
        </div>
      </header>
      <div
        class="settings-view"
        data-open="false"
        aria-hidden="true"
        data-slot="dialog-content"
      ></div>
      <div class="body" data-slot="dialog-content"></div>
    </section>

    <div class="toast" role="status"></div>

  `;

  const selectedOutline = shadow.querySelector(".selected-outline");
  const outline = shadow.querySelector(".hover-outline");
  const hoverLabel = shadow.querySelector(".hover-label");
  const gifFreeze = shadow.querySelector(".gif-freeze");
  const panel = shadow.querySelector(".panel");
  const panelHeader = shadow.querySelector(".panel-header");
  const panelBody = shadow.querySelector(".body");
  const settingsView = shadow.querySelector(".settings-view");
  const settingsButton = shadow.querySelector(".settings-toggle");
  const homeButton = shadow.querySelector(".name");
  const closeButton = shadow.querySelector(".close");
  const toast = shadow.querySelector(".toast");

  function isolateEyewordUiEvent(event) {
    if (!event.composedPath().includes(panel)) {
      return;
    }
    event.stopPropagation();
    if (event.type === "keydown" && event.key === "Escape" && state.active) {
      deactivate();
    }
  }

  for (const eventType of [
    "keydown",
    "keyup",
    "keypress",
    "beforeinput",
    "input",
    "compositionstart",
    "compositionupdate",
    "compositionend",
    "paste",
    "copy",
    "cut",
    "focusin",
    "focusout",
    "click",
    "dblclick",
    "pointerdown",
    "pointermove",
    "pointerup",
    "mousedown",
    "mousemove",
    "mouseup",
    "touchstart",
    "touchmove",
    "touchend",
    "wheel"
  ]) {
    shadow.addEventListener(eventType, isolateEyewordUiEvent);
  }

  function serializeDetails(details) {
    try {
      return JSON.stringify(details, (_key, value) => {
        if (value instanceof Error || value instanceof DOMException) {
          return { name: value.name, message: value.message };
        }
        return value;
      });
    } catch {
      return '{"message":"Details could not be serialized"}';
    }
  }

  function logEvent(event, details = {}, stage = null) {
    if (stage) {
      state.currentStage = stage;
    }

    const entry = {
      sequence: (state.logSequence += 1),
      elapsedMs: Math.round(performance.now() - state.startedAt),
      event,
      details: serializeDetails(details)
    };
    state.logs.push(entry);
    if (state.logs.length > MAX_LOG_ENTRIES) {
      state.logs.splice(0, state.logs.length - MAX_LOG_ENTRIES);
    }
    console.info(
      `[Visualese] +${entry.elapsedMs}ms ${event}`,
      details
    );
    return entry;
  }

  function parseComputedColor(value) {
    if (!value || value === "transparent") {
      return null;
    }
    const channels = value.match(/[\d.]+/g)?.map(Number) || [];
    if (channels.length < 3 || channels.slice(0, 3).some(Number.isNaN)) {
      return null;
    }
    return {
      red: Math.max(0, Math.min(255, channels[0])),
      green: Math.max(0, Math.min(255, channels[1])),
      blue: Math.max(0, Math.min(255, channels[2])),
      alpha:
        channels.length >= 4
          ? Math.max(0, Math.min(1, channels[3]))
          : 1
    };
  }

  function compositeColor(foreground, background) {
    const alpha = foreground.alpha;
    return {
      red: foreground.red * alpha + background.red * (1 - alpha),
      green:
        foreground.green * alpha + background.green * (1 - alpha),
      blue: foreground.blue * alpha + background.blue * (1 - alpha),
      alpha: 1
    };
  }

  function relativeLuminance(color) {
    const channel = (value) => {
      const normalized = value / 255;
      return normalized <= 0.04045
        ? normalized / 12.92
        : ((normalized + 0.055) / 1.055) ** 2.4;
    };
    return (
      channel(color.red) * 0.2126 +
      channel(color.green) * 0.7152 +
      channel(color.blue) * 0.0722
    );
  }

  function themeFromLuminance(luminance) {
    const whiteContrast = 1.05 / (luminance + 0.05);
    const blackContrast = (luminance + 0.05) / 0.05;
    return whiteContrast > blackContrast ? "dark" : "light";
  }

  function fullPageApplicationRoot() {
    if (!document.body) {
      return null;
    }
    const viewportArea = Math.max(
      1,
      window.innerWidth * window.innerHeight
    );
    return [...document.body.children]
      .filter((element) => element !== host)
      .map((element) => {
        const rect = element.getBoundingClientRect();
        const visibleWidth = Math.max(
          0,
          Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0)
        );
        const visibleHeight = Math.max(
          0,
          Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0)
        );
        return {
          element,
          coverage: (visibleWidth * visibleHeight) / viewportArea
        };
      })
      .filter((candidate) => candidate.coverage >= 0.6)
      .sort((left, right) => right.coverage - left.coverage)[0]?.element ||
      null;
  }

  function explicitWebsiteTheme(elements) {
    const themePattern = /(?:^|[\s_-])(dark|night|light|day)(?:$|[\s_-])/i;
    for (const element of elements) {
      if (!element) {
        continue;
      }
      const values = [
        element.getAttribute("data-theme"),
        element.getAttribute("data-color-mode"),
        element.getAttribute("data-mode"),
        element.className
      ];
      for (const value of values) {
        const match =
          typeof value === "string" ? value.match(themePattern) : null;
        if (match) {
          return {
            pageTheme: /dark|night/i.test(match[1]) ? "dark" : "light",
            source: "theme-attribute",
            luminance: null
          };
        }
      }
    }

    for (const element of elements) {
      if (!element) {
        continue;
      }
      const colorScheme = getComputedStyle(element).colorScheme
        .trim()
        .toLowerCase();
      if (/^(dark|light)(?:\s|$)/.test(colorScheme)) {
        return {
          pageTheme: colorScheme.startsWith("dark") ? "dark" : "light",
          source: "color-scheme",
          luminance: null
        };
      }
    }

    const metaScheme =
      document
        .querySelector(
          'meta[name="color-scheme"], meta[name="supported-color-schemes"]'
        )
        ?.content?.trim()
        .toLowerCase() || "";
    if (/^(dark|light)(?:\s|$)/.test(metaScheme)) {
      return {
        pageTheme: metaScheme.startsWith("dark") ? "dark" : "light",
        source: "color-scheme-meta",
        luminance: null
      };
    }
    return null;
  }

  function detectWebsiteTheme() {
    const applicationRoot = fullPageApplicationRoot();
    const elements = [
      document.documentElement,
      document.body,
      applicationRoot
    ].filter(Boolean);
    let composite = { red: 255, green: 255, blue: 255, alpha: 1 };
    let paintedLayers = 0;
    const paintedNames = [];

    for (const element of elements) {
      const color = parseComputedColor(
        getComputedStyle(element).backgroundColor
      );
      if (!color || color.alpha <= 0) {
        continue;
      }
      composite = compositeColor(color, composite);
      paintedLayers += 1;
      paintedNames.push(
        element === document.documentElement
          ? "html"
          : element === document.body
          ? "body"
          : "application-root"
      );
    }

    if (paintedLayers > 0) {
      const luminance = relativeLuminance(composite);
      return {
        pageTheme: themeFromLuminance(luminance),
        source: `background:${paintedNames.join("+")}`,
        luminance: Number(luminance.toFixed(4))
      };
    }

    const explicitTheme = explicitWebsiteTheme(elements);
    if (explicitTheme) {
      return explicitTheme;
    }

    const textColor = parseComputedColor(
      getComputedStyle(document.body || document.documentElement).color
    );
    if (textColor && textColor.alpha > 0) {
      const luminance = relativeLuminance(
        compositeColor(textColor, {
          red: 255,
          green: 255,
          blue: 255,
          alpha: 1
        })
      );
      return {
        pageTheme: luminance >= 0.5 ? "dark" : "light",
        source: "foreground-color",
        luminance: Number(luminance.toFixed(4))
      };
    }

    return {
      pageTheme: window.matchMedia?.("(prefers-color-scheme: dark)")
        .matches
        ? "dark"
        : "light",
      source: "prefers-color-scheme",
      luminance: null
    };
  }

  function applyWebsiteTheme(reason = "detection") {
    const detected = detectWebsiteTheme();
    const extensionTheme =
      detected.pageTheme === "light" ? "dark" : "light";
    const changed =
      state.pageTheme !== null &&
      (state.pageTheme !== detected.pageTheme ||
        state.extensionTheme !== extensionTheme);

    state.pageTheme = detected.pageTheme;
    state.extensionTheme = extensionTheme;
    state.themeSource = detected.source;
    host.dataset.eyewordPageTheme = detected.pageTheme;
    host.dataset.eyewordTheme = extensionTheme;

    logEvent(changed ? "theme.changed" : "theme.detected", {
      reason,
      pageTheme: detected.pageTheme,
      extensionTheme,
      source: detected.source,
      luminance: detected.luminance
    });
  }

  function scheduleWebsiteThemeDetection(reason) {
    clearTimeout(state.themeTimer);
    state.themeTimer = window.setTimeout(() => {
      state.themeTimer = 0;
      if (state.active) {
        applyWebsiteTheme(reason);
      }
    }, 120);
  }

  function startWebsiteThemeWatchers() {
    stopWebsiteThemeWatchers();
    state.themeObserver = new MutationObserver((mutations) => {
      if (
        mutations.some(
          (mutation) =>
            mutation.target !== host && !host.contains(mutation.target)
        )
      ) {
        scheduleWebsiteThemeDetection("document-mutation");
      }
    });
    state.themeObserver.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [
        "class",
        "style",
        "data-theme",
        "data-color-mode",
        "data-mode"
      ]
    });

    state.themeMediaQuery = window.matchMedia?.(
      "(prefers-color-scheme: dark)"
    ) || null;
    state.themeMediaHandler = () =>
      scheduleWebsiteThemeDetection("system-color-scheme");
    state.themeMediaQuery?.addEventListener?.(
      "change",
      state.themeMediaHandler
    );
  }

  function stopWebsiteThemeWatchers() {
    clearTimeout(state.themeTimer);
    state.themeTimer = 0;
    state.themeObserver?.disconnect();
    state.themeObserver = null;
    state.themeMediaQuery?.removeEventListener?.(
      "change",
      state.themeMediaHandler
    );
    state.themeMediaQuery = null;
    state.themeMediaHandler = null;
  }

  function errorDetails(error) {
    return {
      name: error?.name || "Error",
      message: error?.message || String(error)
    };
  }

  function withTimeout(promise, timeoutMs, message, signal) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = window.setTimeout(() => {
        finish(
          reject,
          new DOMException(message, "TimeoutError")
        );
      }, timeoutMs);

      function finish(callback, value) {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        callback(value);
      }

      function onAbort() {
        finish(
          reject,
          new DOMException("The operation was aborted.", "AbortError")
        );
      }

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      Promise.resolve(promise).then(
        (value) => finish(resolve, value),
        (error) => finish(reject, error)
      );
    });
  }

  function startSlowNotice(image, requestId, message) {
    clearTimeout(state.slowNoticeTimer);
    state.slowNoticeTimer = window.setTimeout(() => {
      if (
        requestId !== state.requestId ||
        state.selectedImage !== image ||
        !state.abortController
      ) {
        return;
      }
      logEvent("analysis.still-running", { message }, "Still analyzing");
      updateSelectedPanel(image, loadingMarkup(image, message));
    }, 4000);
  }

  function clearSlowNotice() {
    clearTimeout(state.slowNoticeTimer);
    state.slowNoticeTimer = 0;
  }

  logEvent(
    "content.loaded",
    {
      version: BUILD_VERSION,
      descriptorProfile: DESCRIPTOR_PROFILE,
      documentReadyState: document.readyState,
      languageModelPresent: "LanguageModel" in globalThis
    },
    "Loaded"
  );

  function escapeHtml(value) {
    return String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  const vagueTerms = new Set([
    "abstract",
    "abstraction",
    "artistic",
    "beautiful",
    "cinematic",
    "clean",
    "contemporary",
    "cool",
    "creative",
    "dramatic",
    "minimal",
    "minimalism",
    "minimalist",
    "modern",
    "moody",
    "nice",
    "simple",
    "stylish"
  ]);

  function cleanTerms(value, maxItems, filterVagueTerms = true) {
    if (!Array.isArray(value)) {
      return [];
    }

    return value
      .filter((term) => typeof term === "string")
      .map((term) => term.trim())
      .filter((term) => {
        const normalized = term.toLowerCase();
        const firstWord = normalized.match(/[a-z]+/)?.[0] || "";
        return (
          term &&
          (!filterVagueTerms ||
            (!vagueTerms.has(normalized) && !vagueTerms.has(firstWord)))
        );
      })
      .slice(0, maxItems);
  }

  function normalizeHexColor(value) {
    if (typeof value !== "string") {
      return "";
    }
    const hex = value.trim();
    if (/^#[0-9a-f]{6}$/i.test(hex)) {
      return hex.toUpperCase();
    }
    if (/^#[0-9a-f]{3}$/i.test(hex)) {
      return `#${[...hex.slice(1)]
        .map((channel) => `${channel}${channel}`)
        .join("")}`.toUpperCase();
    }
    return "";
  }

  function normalizeColors(value, maxItems = 6) {
    if (!Array.isArray(value)) {
      return [];
    }

    const seen = new Set();
    const colors = [];
    for (const entry of value) {
      const name =
        typeof entry?.name === "string" ? entry.name.trim().slice(0, 48) : "";
      const hex = normalizeHexColor(entry?.hex);
      if (!name || !hex || seen.has(hex)) {
        continue;
      }
      seen.add(hex);
      colors.push({ name, hex });
      if (colors.length >= maxItems) {
        break;
      }
    }
    return colors;
  }

  function normalizeFastDescriptors(value, usesCustomPrompt = false) {
    if (!value || typeof value !== "object") {
      throw new TypeError("The model returned an invalid descriptor object.");
    }

    const normalized = {
      keywords: cleanTerms(
        value.keywords,
        usesCustomPrompt ? 20 : 10,
        !usesCustomPrompt
      ),
      colors: normalizeColors(value.colors)
    };

    if (normalized.keywords.length < (usesCustomPrompt ? 1 : 6)) {
      throw new TypeError("The model response did not contain descriptors.");
    }

    return normalized;
  }

  function isGifImage(visual) {
    if (!(visual instanceof HTMLImageElement)) {
      return false;
    }
    const source = visual.currentSrc || visual.src || "";
    return (
      /^data:image\/gif(?:;|,)/i.test(source) ||
      /\.gif(?:$|[?#])/i.test(source) ||
      /[?&](?:format|fm)=gif(?:&|$)/i.test(source)
    );
  }

  function visualType(visual) {
    if (visual instanceof HTMLVideoElement) {
      return "paused-video";
    }
    return isGifImage(visual) ? "paused-gif" : "image";
  }

  function visualLoadingMessage(visual) {
    if (visual instanceof HTMLVideoElement) {
      return "Reading the paused frame";
    }
    if (isGifImage(visual)) {
      return "Reading the paused GIF frame";
    }
    return "Reading the image";
  }

  function getVisualFromEvent(event) {
    for (const node of event.composedPath()) {
      if (node === host) {
        return null;
      }
      if (
        node instanceof HTMLImageElement ||
        node instanceof HTMLVideoElement
      ) {
        return node;
      }
    }
    if (
      Number.isFinite(event.clientX) &&
      Number.isFinite(event.clientY)
    ) {
      for (const node of document.elementsFromPoint(
        event.clientX,
        event.clientY
      )) {
        if (node === host) {
          return null;
        }
        if (
          node instanceof HTMLImageElement ||
          node instanceof HTMLVideoElement
        ) {
          return node;
        }
      }
      for (const node of event.composedPath()) {
        if (
          !(node instanceof Element) ||
          node === host ||
          node === document.body ||
          node === document.documentElement
        ) {
          continue;
        }
        for (const visual of node.querySelectorAll("video, img")) {
          const rect = visual.getBoundingClientRect();
          if (
            event.clientX >= rect.left &&
            event.clientX <= rect.right &&
            event.clientY >= rect.top &&
            event.clientY <= rect.bottom
          ) {
            return visual;
          }
        }
      }
    }
    return null;
  }

  function isUsableVisual(visual) {
    const isImage = visual instanceof HTMLImageElement;
    const isPausedVideo =
      visual instanceof HTMLVideoElement &&
      visual.paused &&
      visual.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
      visual.videoWidth > 0 &&
      visual.videoHeight > 0;
    if (!isImage && !isPausedVideo) {
      return false;
    }

    const rect = visual.getBoundingClientRect();
    return (
      visual.isConnected &&
      rect.width >= 24 &&
      rect.height >= 24 &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < window.innerHeight &&
      rect.left < window.innerWidth
    );
  }

  function visualOutlineMargin(visual) {
    return visual instanceof HTMLVideoElement ? 7 : 5;
  }

  function positionHoverUi(image) {
    if (
      !state.active ||
      image === state.hoverSuppressedImage ||
      !isUsableVisual(image)
    ) {
      hideHoverUi();
      return;
    }

    const rect = image.getBoundingClientRect();
    const margin = visualOutlineMargin(image);

    const outlineLeft = Math.round(rect.left - margin);
    const outlineTop = Math.round(rect.top - margin);

    Object.assign(outline.style, {
      display: "block",
      left: `${outlineLeft}px`,
      top: `${outlineTop}px`,
      width: `${Math.round(rect.width + margin * 2)}px`,
      height: `${Math.round(rect.height + margin * 2)}px`
    });
    hoverLabel.textContent =
      image instanceof HTMLVideoElement
        ? "Click to describe paused frame"
        : isGifImage(image)
        ? "Click to pause and describe GIF"
        : "Click to describe";

    Object.assign(hoverLabel.style, {
      display: "block",
      visibility: "hidden"
    });
    const labelRect = hoverLabel.getBoundingClientRect();
    const labelWidth = labelRect.width || 170;
    const labelHeight = labelRect.height || 30;
    const preferredTop = outlineTop - labelHeight - 6;
    const left = Math.min(
      Math.max(8, outlineLeft),
      Math.max(8, window.innerWidth - labelWidth - 8)
    );
    const top =
      preferredTop >= 8
        ? preferredTop
        : Math.min(
            window.innerHeight - labelHeight - 8,
            rect.bottom + margin + 6
          );

    Object.assign(hoverLabel.style, {
      display: "block",
      visibility: "visible",
      left: `${Math.round(left)}px`,
      top: `${Math.round(top)}px`
    });
  }

  function scheduleHoverPosition(image) {
    cancelAnimationFrame(state.hoverFrame);
    state.hoverFrame = requestAnimationFrame(() => positionHoverUi(image));
  }

  function hideHoverUi() {
    cancelAnimationFrame(state.hoverFrame);
    state.hoverFrame = 0;
    outline.style.display = "none";
    hoverLabel.style.display = "none";
  }

  function positionSelectedOutline(image) {
    const rect = image?.getBoundingClientRect?.();
    if (
      !state.active ||
      !image?.isConnected ||
      !rect ||
      rect.width < 1 ||
      rect.height < 1 ||
      rect.bottom <= 0 ||
      rect.right <= 0 ||
      rect.top >= window.innerHeight ||
      rect.left >= window.innerWidth
    ) {
      selectedOutline.style.display = "none";
      return;
    }

    const margin = visualOutlineMargin(image);
    Object.assign(selectedOutline.style, {
      display: "block",
      left: `${Math.round(rect.left - margin)}px`,
      top: `${Math.round(rect.top - margin)}px`,
      width: `${Math.round(rect.width + margin * 2)}px`,
      height: `${Math.round(rect.height + margin * 2)}px`
    });
  }

  function scheduleSelectedOutline(image) {
    cancelAnimationFrame(state.selectedFrame);
    state.selectedFrame = requestAnimationFrame(() => {
      state.selectedFrame = 0;
      positionSelectedOutline(image);
    });
  }

  function hideSelectedOutline() {
    cancelAnimationFrame(state.selectedFrame);
    state.selectedFrame = 0;
    selectedOutline.style.display = "none";
  }

  function positionPanel(image) {
    if (state.panelPosition) {
      Object.assign(panel.style, {
        left: `${Math.round(state.panelPosition.left)}px`,
        top: `${Math.round(state.panelPosition.top)}px`
      });
      return;
    }

    if (
      !image?.isConnected ||
      !(
        image instanceof HTMLImageElement ||
        image instanceof HTMLVideoElement
      )
    ) {
      state.panelPosition = { left: 12, top: 12 };
      positionPanel(image);
      return;
    }

    const rect = image.getBoundingClientRect();
    const panelWidth = Math.min(
      PANEL_MAX_WIDTH,
      window.innerWidth - 24
    );
    const panelHeight = Math.min(panel.offsetHeight || 360, window.innerHeight - 24);
    const gap = 12;

    let left = rect.right + gap;
    if (left + panelWidth > window.innerWidth - 12) {
      left = rect.left - panelWidth - gap;
    }
    if (left < 12) {
      left = Math.max(12, window.innerWidth - panelWidth - 12);
    }

    const top = Math.min(
      Math.max(12, rect.top),
      Math.max(12, window.innerHeight - panelHeight - 12)
    );

    state.panelPosition = { left, top };
    positionPanel(image);
  }

  function resetCloudResults() {
    for (const provider of Object.keys(CLOUD_PROVIDERS)) {
      state.cloudResults[provider] = {
        status: !state.modelOutputs[provider]
          ? "disabled"
          : state.apiKeyConfigured[provider]
          ? "waiting"
          : "needs-key",
        descriptors: null,
        error: "",
        elapsedMs: null
      };
    }
    state.selectedImageDataUrl = null;
  }

  function colorPaletteMarkup(colors) {
    if (!Array.isArray(colors) || colors.length === 0) {
      return "";
    }

    const items = colors
      .map(
        ({ name, hex }) => `
          <span class="color-item">
            <span
              class="color-swatch"
              style="--visualese-swatch:${escapeHtml(hex)}"
              aria-label="${escapeHtml(`${name}, ${hex}`)}"
              title="${escapeHtml(`${name} · ${hex}`)}"
            ></span>
            <span class="color-name">${escapeHtml(name)}</span>
          </span>
        `
      )
      .join("");

    return `
      <section class="color-palette" aria-label="Colors">
        <div class="color-palette-items">${items}</div>
      </section>
    `;
  }

  function modelCardMarkup(model, name, content) {
    const tooltipId = `eyeword-model-tooltip-${model}`;
    return `
      <article
        class="provider-card"
        data-eyeword-provider="${model}"
        data-slot="card"
      >
        <div class="provider-header" data-slot="card-header">
          <button
            class="provider-info"
            type="button"
            aria-label="Model: ${escapeHtml(name)}"
            aria-describedby="${tooltipId}"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="9"></circle>
              <path d="M12 11v5M12 8h.01"></path>
            </svg>
            <span
              class="provider-tooltip"
              id="${tooltipId}"
              role="tooltip"
            >${escapeHtml(name)}</span>
          </button>
        </div>
        <div data-slot="card-content">${content}</div>
      </article>
    `;
  }

  function localModelCardMarkup() {
    if (!state.modelOutputs.local) {
      return "";
    }
    return modelCardMarkup(
      "local",
      "Chrome Prompt API · local",
      state.localMarkup
    );
  }

  function providerCardMarkup(provider) {
    if (!state.modelOutputs[provider]) {
      return "";
    }
    const config = CLOUD_PROVIDERS[provider];
    const result = state.cloudResults[provider];
    let content = "";

    if (result.status === "success" && result.descriptors) {
      const chips = result.descriptors.keywords
        .map(
          (term) =>
            `<span class="provider-chip" data-slot="badge">${escapeHtml(
              term
            )}</span>`
        )
        .join("");
      content = `
        <div class="provider-chips">${chips}</div>
        ${colorPaletteMarkup(result.descriptors.colors)}
      `;
    } else if (result.status === "loading") {
      content = `
        <p class="provider-state loading-sheen" role="status">Taking a look...</p>
      `;
    } else {
      const message =
        result.status === "error"
          ? `<p class="provider-state error">${escapeHtml(result.error)}</p>`
          : `<p class="provider-state">${
              result.status === "locked"
                ? "Unlock your API key to continue."
                : result.status === "waiting"
                ? "Image ready. Run this model."
                : "Open settings to add an API key."
            }</p>`;
      content = `
        ${message}
        ${
          state.apiKeyConfigured[provider] && !state.apiKeysLocked
            ? `
          <button
            class="provider-run"
            type="button"
            data-eyeword-run-provider="${provider}"
            data-slot="button"
          >${result.status === "error" ? "Retry" : "Run"}</button>
            `
            : ""
        }
      `;
    }

    return modelCardMarkup(provider, config.name, content);
  }

  function selectedCloudProvider() {
    return state.modelOutputs.gemini ? "gemini" : "openai";
  }

  function modelToggleMarkup({ onboarding = false } = {}) {
    const inputAttribute = onboarding
      ? "data-eyeword-onboarding-model"
      : "data-eyeword-model-output";
    const inputName = onboarding
      ? "eyeword-onboarding-model"
      : "eyeword-model";
    return `
      <div
        class="model-toggle-group"
        role="group"
        aria-label="Model outputs"
        data-slot="toggle-group"
      >
        ${[
          ["openai", "GPT"],
          ["gemini", "Gemini"]
        ]
          .map(
            ([model, label]) => `
              <label
                class="model-toggle-item"
                data-slot="toggle-group-item"
              >
                <input
                  class="model-toggle-input"
                  type="radio"
                  name="${inputName}"
                  aria-label="${label} output"
                  ${inputAttribute}="${model}"
                  ${state.modelOutputs[model] ? "checked" : ""}
                >
                <span class="model-toggle-label">${label}</span>
              </label>
            `
          )
          .join("")}
      </div>
    `;
  }

  function passphraseFieldMarkup({ onboarding = false } = {}) {
    const id = onboarding
      ? "eyeword-first-run-passphrase"
      : "eyeword-passphrase";
    const attribute = onboarding
      ? "data-eyeword-onboarding-passphrase"
      : "data-eyeword-passphrase";
    return `
      <label class="key-label passphrase-label" for="${id}">Passphrase</label>
      <input
        id="${id}"
        class="key-input passphrase-input"
        type="password"
        autocomplete="off"
        spellcheck="false"
        aria-label="API key passphrase"
        placeholder="At least 8 characters"
        ${attribute}
        data-slot="input"
      >
    `;
  }

  function unlockKeysMarkup({ onboarding = false } = {}) {
    const passphraseAttribute = onboarding
      ? "data-eyeword-onboarding-passphrase"
      : "data-eyeword-passphrase";
    const unlockAttribute = onboarding
      ? "data-eyeword-unlock-first-run-keys"
      : "data-eyeword-unlock-keys";
    const actionLabel = state.apiKeysNeedMigration ? "Protect" : "Unlock";
    return `
      <section
        class="first-run-setup"
        aria-label="Unlock Visualese"
        ${onboarding ? "data-eyeword-first-run-setup" : ""}
        data-slot="card"
      >
        ${
          state.firstRunSetupError || state.keySettingsError
            ? `<p class="key-error">${escapeHtml(
                state.firstRunSetupError || state.keySettingsError
              )}</p>`
            : ""
        }
        <div class="key-row" data-slot="field">
          <label class="key-label passphrase-label" for="eyeword-${
            onboarding ? "first-run-" : ""
          }unlock-passphrase">Passphrase</label>
          <input
            id="eyeword-${onboarding ? "first-run-" : ""}unlock-passphrase"
            class="key-input passphrase-input"
            type="password"
            autocomplete="off"
            spellcheck="false"
            aria-label="API key passphrase"
            placeholder="${
              state.apiKeysNeedMigration
                ? "Create at least 8 characters"
                : "Enter passphrase to unlock"
            }"
            ${passphraseAttribute}
            data-slot="input"
          >
          <p class="cloud-disclosure">
            ${
              state.apiKeysNeedMigration
                ? "Create a passphrase to encrypt the API key already saved in this Chrome profile. Visualese never stores the passphrase."
                : "Unlock your encrypted API key for this Chrome session. Visualese never stores the passphrase."
            }
          </p>
        </div>
        <div class="passphrase-actions">
          <button
            class="key-forget"
            type="button"
            data-eyeword-forget-keys
            data-slot="button"
          >Forget saved API key</button>
          <button
            class="key-save"
            type="button"
            ${unlockAttribute}
            data-slot="button"
          >${actionLabel}</button>
        </div>
      </section>
    `;
  }

  function firstRunSetupMarkup() {
    if (state.apiKeysLocked) {
      return unlockKeysMarkup({ onboarding: true });
    }
    const selectedProvider = selectedCloudProvider();
    const selectedResult = state.cloudResults[selectedProvider];
    const statusMarkup =
      selectedResult.status === "loading"
        ? '<p class="provider-state loading-sheen" role="status">Taking a look...</p>'
        : selectedResult.status === "error"
        ? `<p class="key-error">${escapeHtml(selectedResult.error)}</p>`
        : state.firstRunSetupError
        ? `<p class="key-error">${escapeHtml(state.firstRunSetupError)}</p>`
        : "";

    return `
      <section
        class="first-run-setup"
        aria-label="Set up Visualese"
        data-eyeword-first-run-setup
        data-slot="card"
      >
        ${statusMarkup}
        <fieldset class="model-output-settings" data-slot="field-set">
          <legend class="model-output-title">Model</legend>
          ${modelToggleMarkup({ onboarding: true })}
        </fieldset>
        ${["openai", "gemini"]
          .map((provider) => {
            const providerLabel = provider === "openai" ? "OpenAI" : "Gemini";
            return `
              <div
                class="key-row first-run-key-row"
                data-eyeword-onboarding-key-row="${provider}"
                ${provider === selectedProvider ? "" : "hidden"}
                data-slot="field"
              >
                <label class="key-label" for="eyeword-first-run-${provider}-key">${providerLabel} API key</label>
                <input
                  id="eyeword-first-run-${provider}-key"
                  class="key-input"
                  type="password"
                  autocomplete="off"
                  spellcheck="false"
                  aria-label="${providerLabel} API key"
                  placeholder="${
                    provider === "openai" ? "sk-..." : "Paste API key"
                  }"
                  data-eyeword-onboarding-key="${provider}"
                  data-slot="input"
                >
                <span></span>
                <p class="cloud-disclosure">
                  Selecting ${provider === "openai" ? "GPT" : "Gemini"} and saving means the image you click and your prompt are sent directly to ${provider === "openai" ? "OpenAI" : "Google"} for analysis. Visualese does not retain them. Your API key is encrypted in this Chrome profile.
                </p>
              </div>
            `;
          })
          .join("")}
        <div class="key-row" data-slot="field">
          ${passphraseFieldMarkup({ onboarding: true })}
          <p class="cloud-disclosure">
            Create a passphrase to protect your API key. Visualese never stores the passphrase; you will use it to unlock after restarting Chrome.
          </p>
        </div>
        <div class="settings-footer" data-slot="card-footer">
          <button
            class="key-save"
            type="button"
            data-eyeword-save-first-run-key
            data-slot="button"
          >Save</button>
        </div>
      </section>
    `;
  }

  function keySettingsMarkup() {
    if (state.apiKeysLocked) {
      return unlockKeysMarkup();
    }
    return `
      <section
        class="key-settings"
        aria-label="Visualese settings"
        data-slot="card"
      >
        <div class="key-settings-body">
          ${
            state.keySettingsError
              ? `<p class="key-error">${escapeHtml(
                  state.keySettingsError
                )}</p>`
              : ""
          }
          <fieldset class="model-output-settings" data-slot="field-set">
            <legend class="model-output-title">Model</legend>
            ${modelToggleMarkup()}
          </fieldset>
          ${["openai", "gemini"]
            .filter((provider) => state.modelOutputs[provider])
            .map((provider) => {
              const configured = state.apiKeyConfigured[provider];
              const providerLabel =
                provider === "openai" ? "OpenAI" : "Gemini";
              return `
                <div class="key-row" data-slot="field">
                  <label class="key-label" for="eyeword-${provider}-key">${providerLabel} API key</label>
                  <input
                    id="eyeword-${provider}-key"
                    class="key-input"
                    type="password"
                    autocomplete="off"
                    spellcheck="false"
                    aria-label="${providerLabel} API key"
                    placeholder="${
                      configured
                        ? "Configured — enter to replace"
                        : provider === "openai"
                        ? "sk-..."
                        : "Paste API key"
                    }"
                    data-eyeword-key="${provider}"
                    data-slot="input"
                  >
                  ${
                    configured
                      ? `<button
                          class="key-clear"
                          type="button"
                          aria-label="Clear ${providerLabel} API key"
                          title="Clear ${providerLabel} API key"
                          data-eyeword-clear-key="${provider}"
                          data-slot="button"
                        >
                          <svg class="key-clear-icon" viewBox="0 0 24 24" aria-hidden="true">
                            <path d="M3 6h18"></path>
                            <path d="M8 6V4h8v2"></path>
                            <path d="m19 6-1 14H6L5 6"></path>
                            <path d="M10 11v5M14 11v5"></path>
                          </svg>
                        </button>`
                      : "<span></span>"
                  }
                  <p class="cloud-disclosure">
                    Selecting ${provider === "openai" ? "GPT" : "Gemini"} and saving means the image you click and your prompt are sent directly to ${provider === "openai" ? "OpenAI" : "Google"} for analysis. Visualese does not retain them. Your API key is encrypted in this Chrome profile.${configured ? "" : " Create a passphrase to protect it; Visualese never stores the passphrase."}
                  </p>
                  ${
                    configured
                      ? ""
                      : passphraseFieldMarkup()
                  }
                </div>
              `;
            })
            .join("")}
          <label class="prompt-setting">
            <span class="prompt-label">Custom prompt</span>
            <textarea
              class="prompt-input"
              maxlength="2000"
              placeholder="Example: Focus on editorial typography, print production, and motion-system vocabulary."
              data-eyeword-custom-prompt
              data-slot="textarea"
            >${escapeHtml(state.customPrompt)}</textarea>
          </label>
          <div class="settings-footer" data-slot="card-footer">
            <button
              class="key-save"
              type="button"
              data-eyeword-save-keys
              data-slot="button"
            >
              Save
            </button>
          </div>
        </div>
      </section>
    `;
  }

  function providerComparisonMarkup() {
    const cards = [
      ...(globalThis.__eyewordTest && state.modelOutputs.local
        ? [localModelCardMarkup()]
        : []),
      ...["openai", "gemini"]
      .filter((provider) => state.modelOutputs[provider])
      .map((provider) => providerCardMarkup(provider))
    ].filter(Boolean);
    if (!cards.length) {
      return "";
    }
    return `
      <section class="provider-list" aria-label="Model results">
        ${cards.join(
          '<div class="provider-divider" aria-hidden="true"></div>'
        )}
      </section>
    `;
  }

  function selectedPreviewMarkup() {
    if (!state.selectedImage) {
      return "";
    }
    const image = state.selectedImage;
    const width =
      image instanceof HTMLVideoElement
        ? image.videoWidth
        : image.naturalWidth;
    const height =
      image instanceof HTMLVideoElement
        ? image.videoHeight
        : image.naturalHeight;
    const rect = image.getBoundingClientRect();
    const aspectRatio =
      Number.isFinite(width / height) && width > 0 && height > 0
        ? width / height
        : rect.width > 0 && rect.height > 0
        ? rect.width / rect.height
        : 1;
    const previewWidth = Math.max(
      3,
      Math.min(
        10002,
        aspectRatio * PREVIEW_MAX_HEIGHT + 2
      )
    );
    return `
      <section
        class="selected-preview"
        aria-label="Selected visual"
        data-slot="card"
        style="--eyeword-preview-width: ${previewWidth.toFixed(2)}px"
      >
        ${thumbnailMarkup(image)}
      </section>
    `;
  }

  function renderPanelBody() {
    const anyModelEnabled = Object.values(state.modelOutputs).some(Boolean);
    const showFirstRunSetup =
      Boolean(state.selectedImage) &&
      !state.modelOutputs.local &&
      state.showMainSetup;
    panelBody.innerHTML = `
      ${selectedPreviewMarkup()}
      ${
        state.selectedImage
          ? '<div class="results-divider" aria-hidden="true"></div>'
          : ""
      }
      ${
        showFirstRunSetup
          ? firstRunSetupMarkup()
          : providerComparisonMarkup()
      }
      ${
        anyModelEnabled
          ? ""
          : '<p class="provider-state">All model outputs are off. Open settings to turn one on.</p>'
      }
    `;
  }

  function renderSettingsView() {
    settingsView.innerHTML = keySettingsMarkup();
  }

  function setSettingsOpen(open) {
    state.settingsOpen = Boolean(open);
    settingsView.dataset.open = String(state.settingsOpen);
    settingsView.setAttribute("aria-hidden", String(!state.settingsOpen));
    settingsButton.setAttribute("aria-expanded", String(state.settingsOpen));
    settingsButton.setAttribute(
      "aria-label",
      state.settingsOpen ? "Close settings" : "Open settings"
    );
    panelBody.style.display = state.settingsOpen ? "none" : "block";
    if (state.settingsOpen) {
      renderSettingsView();
    }
    requestAnimationFrame(() => positionPanel(state.selectedImage));
  }

  function showPanel(image, markup) {
    const isOpening = panel.style.display !== "block";
    state.selectedImage = image;
    state.localMarkup = markup;
    renderPanelBody();
    renderSettingsView();
    if (isOpening) {
      state.panelPosition = null;
      panel.style.visibility = "hidden";
    }
    panel.style.display = "block";
    if (isOpening) {
      positionPanel(image);
      panel.style.visibility = "visible";
    } else {
      requestAnimationFrame(() => positionPanel(image));
    }
  }

  function thumbnailMarkup(image) {
    const source =
      state.selectedImage === image && state.selectedImageDataUrl
        ? state.selectedImageDataUrl
        : image instanceof HTMLVideoElement
        ? image.poster || ""
        : image.currentSrc || image.src || "";
    if (!source) {
      return `<span class="thumbnail" aria-hidden="true" data-slot="avatar"></span>`;
    }
    return `
      <img
        class="thumbnail"
        src="${escapeHtml(source)}"
        alt=""
        data-slot="avatar"
      >
    `;
  }

  function canvasToJpegBlob(canvas) {
    return new Promise((resolve, reject) => {
      try {
        canvas.toBlob(
          (blob) => {
            if (blob) {
              resolve(blob);
            } else {
              reject(
                new DOMException(
                  "Chrome could not encode the paused video frame.",
                  "EncodingError"
                )
              );
            }
          },
          "image/jpeg",
          0.84
        );
      } catch (error) {
        reject(error);
      }
    });
  }

  function waitForCleanCaptureFrame(signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException("The operation was aborted.", "AbortError"));
        return;
      }
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (signal.aborted) {
            reject(
              new DOMException("The operation was aborted.", "AbortError")
            );
          } else {
            resolve();
          }
        });
      });
    });
  }

  function positionFrozenGif() {
    const image = state.frozenGif;
    if (!image?.isConnected) {
      gifFreeze.style.display = "none";
      return;
    }
    const rect = image.getBoundingClientRect();
    if (
      rect.width < 1 ||
      rect.height < 1 ||
      rect.bottom <= 0 ||
      rect.right <= 0 ||
      rect.top >= window.innerHeight ||
      rect.left >= window.innerWidth
    ) {
      gifFreeze.style.display = "none";
      return;
    }
    const imageStyle = getComputedStyle(image);
    Object.assign(gifFreeze.style, {
      display: "block",
      left: `${Math.round(rect.left)}px`,
      top: `${Math.round(rect.top)}px`,
      width: `${Math.round(rect.width)}px`,
      height: `${Math.round(rect.height)}px`,
      borderRadius: imageStyle.borderRadius
    });
  }

  function clearFrozenGif() {
    if (!state.frozenGif) {
      return;
    }
    logEvent("gif.resumed", {});
    state.frozenGif = null;
    state.frozenGifBlobPromise = null;
    gifFreeze.style.display = "none";
    gifFreeze.width = 1;
    gifFreeze.height = 1;
  }

  async function preparePausedGifFrame(image, signal) {
    if (state.frozenGif === image && state.frozenGifBlobPromise) {
      return state.frozenGifBlobPromise;
    }

    clearFrozenGif();
    const sourceWidth = Math.max(1, image.naturalWidth || 1);
    const sourceHeight = Math.max(1, image.naturalHeight || 1);
    const scale = Math.min(
      1,
      768 / Math.max(sourceWidth, sourceHeight)
    );
    const outputWidth = Math.max(1, Math.round(sourceWidth * scale));
    const outputHeight = Math.max(1, Math.round(sourceHeight * scale));
    gifFreeze.width = outputWidth;
    gifFreeze.height = outputHeight;
    const context = gifFreeze.getContext("2d", { alpha: false });
    if (!context) {
      throw new DOMException(
        "Chrome could not freeze the selected GIF frame.",
        "NotReadableError"
      );
    }
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, outputWidth, outputHeight);
    context.drawImage(image, 0, 0, outputWidth, outputHeight);
    state.frozenGif = image;
    positionFrozenGif();
    logEvent(
      "gif.paused-frame.start",
      { sourceWidth, sourceHeight, outputWidth, outputHeight },
      "Capturing paused GIF frame"
    );

    const blobPromise = (async () => {
      try {
        const blob = await canvasToJpegBlob(gifFreeze);
        logEvent(
          "gif.paused-frame.complete",
          {
            method: "image-canvas",
            outputWidth,
            outputHeight,
            blobBytes: blob.size
          },
          "Paused GIF frame prepared"
        );
        return blob;
      } catch (error) {
        if (signal.aborted) {
          throw new DOMException(
            "The operation was aborted.",
            "AbortError"
          );
        }
        logEvent("gif.paused-frame.canvas-fallback", errorDetails(error));
      }

      const rect = image.getBoundingClientRect();
      const hiddenElements = [outline, hoverLabel, panel, toast];
      const previousVisibility = hiddenElements.map(
        (element) => element.style.visibility
      );
      hiddenElements.forEach((element) => {
        element.style.visibility = "hidden";
      });
      try {
        await waitForCleanCaptureFrame(signal);
        const response = await withTimeout(
          chrome.runtime.sendMessage({
            type: "EYEWORD_PREPARE_PAUSED_GIF_FRAME",
            rect: {
              left: rect.left,
              top: rect.top,
              width: rect.width,
              height: rect.height
            },
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight
          }),
          IMAGE_PREP_TIMEOUT_MS,
          "Chrome did not capture the paused GIF frame within 15 seconds.",
          signal
        );
        if (!response?.ok || !response.dataUrl) {
          throw new DOMException(
            response?.error || "Chrome could not capture the paused GIF frame.",
            response?.errorName || "NotReadableError"
          );
        }
        const blob = await (await fetch(response.dataUrl)).blob();
        logEvent(
          "gif.paused-frame.complete",
          {
            method: "visible-viewport",
            outputWidth: response.diagnostics?.outputWidth ?? null,
            outputHeight: response.diagnostics?.outputHeight ?? null,
            blobBytes: blob.size
          },
          "Paused GIF frame prepared"
        );
        return blob;
      } finally {
        hiddenElements.forEach((element, index) => {
          element.style.visibility = previousVisibility[index];
        });
      }
    })();

    state.frozenGifBlobPromise = blobPromise;
    return blobPromise;
  }

  async function preparePausedVideoFrame(video, signal) {
    if (
      !video.paused ||
      video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
      video.videoWidth <= 0 ||
      video.videoHeight <= 0
    ) {
      throw new DOMException(
        "Pause the video on a visible frame before selecting it.",
        "InvalidStateError"
      );
    }

    logEvent(
      "video.paused-frame.start",
      {
        videoWidth: video.videoWidth,
        videoHeight: video.videoHeight,
        currentTime: Number(video.currentTime.toFixed(3))
      },
      "Capturing paused frame"
    );

    try {
      const scale = Math.min(
        1,
        768 / Math.max(video.videoWidth, video.videoHeight)
      );
      const outputWidth = Math.max(1, Math.round(video.videoWidth * scale));
      const outputHeight = Math.max(1, Math.round(video.videoHeight * scale));
      const canvas = document.createElement("canvas");
      canvas.width = outputWidth;
      canvas.height = outputHeight;
      const context = canvas.getContext("2d", { alpha: false });
      if (!context) {
        throw new DOMException(
          "Chrome could not read the paused video frame.",
          "NotReadableError"
        );
      }
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, outputWidth, outputHeight);
      context.drawImage(video, 0, 0, outputWidth, outputHeight);
      const blob = await canvasToJpegBlob(canvas);
      logEvent(
        "video.paused-frame.complete",
        {
          method: "video-canvas",
          outputWidth,
          outputHeight,
          blobBytes: blob.size
        },
        "Paused frame prepared"
      );
      return blob;
    } catch (error) {
      if (signal.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      logEvent("video.paused-frame.canvas-fallback", errorDetails(error));
    }

    const rect = video.getBoundingClientRect();
    const previousVisibility = host.style.visibility;
    host.style.visibility = "hidden";
    try {
      await waitForCleanCaptureFrame(signal);
      const response = await withTimeout(
        chrome.runtime.sendMessage({
          type: "EYEWORD_PREPARE_PAUSED_VIDEO_FRAME",
          rect: {
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height
          },
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight
        }),
        IMAGE_PREP_TIMEOUT_MS,
        "Chrome did not capture the paused video frame within 15 seconds.",
        signal
      );
      if (!response?.ok || !response.dataUrl) {
        throw new DOMException(
          response?.error || "Chrome could not capture the paused video frame.",
          response?.errorName || "NotReadableError"
        );
      }
      const blob = await (await fetch(response.dataUrl)).blob();
      logEvent(
        "video.paused-frame.complete",
        {
          method: "visible-viewport",
          outputWidth: response.diagnostics?.outputWidth ?? null,
          outputHeight: response.diagnostics?.outputHeight ?? null,
          blobBytes: blob.size
        },
        "Paused frame prepared"
      );
      return blob;
    } finally {
      host.style.visibility = previousVisibility;
    }
  }

  function prepareSelectedVisual(visual, signal) {
    if (visual instanceof HTMLVideoElement) {
      return preparePausedVideoFrame(visual, signal);
    }
    return isGifImage(visual)
      ? preparePausedGifFrame(visual, signal)
      : prepareSelectedImage(visual, signal);
  }

  async function prepareSelectedImage(image, signal) {
    const imageUrl = image.currentSrc || image.src || "";
    let protocol = "unknown";
    try {
      protocol = new URL(imageUrl, location.href).protocol;
    } catch {
      // The background request will return the actionable source error.
    }

    logEvent(
      "image.full-source.start",
      {
        naturalWidth: image.naturalWidth,
        naturalHeight: image.naturalHeight,
        protocol
      },
      "Loading full image"
    );

    try {
      const response = await withTimeout(
        chrome.runtime.sendMessage({
          type: "EYEWORD_PREPARE_FULL_IMAGE",
          imageUrl,
          pageOrigin: location.origin
        }),
        IMAGE_PREP_TIMEOUT_MS,
        "Chrome did not prepare the full image within 15 seconds.",
        signal
      );

      logEvent("image.full-source.response", {
        ok: Boolean(response?.ok),
        backgroundElapsedMs: response?.diagnostics?.elapsedMs ?? null,
        sourceWidth: response?.diagnostics?.sourceWidth ?? null,
        sourceHeight: response?.diagnostics?.sourceHeight ?? null,
        outputWidth: response?.diagnostics?.outputWidth ?? null,
        outputHeight: response?.diagnostics?.outputHeight ?? null
      });

      if (!response?.ok || !response.dataUrl) {
        throw new DOMException(
          response?.error || "Chrome could not read the full-size image.",
          response?.errorName || "NotReadableError"
        );
      }

      const blob = await (await fetch(response.dataUrl)).blob();
      logEvent(
        "image.full-source.complete",
        {
          outputWidth: response.diagnostics?.outputWidth ?? null,
          outputHeight: response.diagnostics?.outputHeight ?? null,
          blobBytes: blob.size
        },
        "Full image prepared"
      );
      return blob;
    } catch (error) {
      logEvent(
        "image.full-source.failed",
        errorDetails(error),
        "Full image failed"
      );
      throw error;
    }
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () =>
        reject(
          new DOMException(
            "Visualese could not prepare the cloud-analysis image.",
            "EncodingError"
          )
        );
      reader.readAsDataURL(blob);
    });
  }

  function cloudErrorMessage(provider, error) {
    const providerName = CLOUD_PROVIDERS[provider].name;
    if (error?.name === "TimeoutError") {
      return `${providerName} took longer than 45 seconds. Try again.`;
    }
    return (
      error?.message ||
      `${providerName} could not analyze this image. Check the API key and try again.`
    );
  }

  async function runCloudProvider(provider, image, requestId) {
    if (
      !state.modelOutputs[provider] ||
      !state.apiKeyConfigured[provider] ||
      state.apiKeysLocked ||
      !state.selectedImageBlob ||
      state.selectedImage !== image ||
      requestId !== state.requestId
    ) {
      return;
    }

    state.cloudResults[provider] = {
      status: "loading",
      descriptors: null,
      error: "",
      elapsedMs: null
    };
    refreshProviderComparison(image);
    logEvent(
      `cloud.${provider}.request-start`,
      {
        requestId,
        model:
          provider === "openai" ? "gpt-5.6-sol" : "gemini-3.6-flash",
        mode: provider === "openai" ? "reasoning:none" : "thinking:minimal"
      },
      "Comparing models"
    );

    try {
      if (!state.selectedImageDataUrl) {
        state.selectedImageDataUrl = await blobToDataUrl(
          state.selectedImageBlob
        );
      }
      const response = await withTimeout(
        chrome.runtime.sendMessage({
          type: "EYEWORD_ANALYZE_CLOUD",
          provider,
          imageDataUrl: state.selectedImageDataUrl,
          systemPrompt: state.currentAnalysisSystemPrompt,
          userPrompt: state.currentAnalysisPrompt || buildAnalysisPrompt(),
          responseSchema:
            state.currentResponseSchema || buildAnalysisResponseSchema(),
          requestId
        }),
        CLOUD_PROMPT_TIMEOUT_MS,
        `${CLOUD_PROVIDERS[provider].name} did not respond within 45 seconds.`
      );

      if (requestId !== state.requestId || state.selectedImage !== image) {
        logEvent(`cloud.${provider}.response-stale`, { requestId });
        return;
      }
      if (!response?.ok) {
        throw new Error(
          response?.error ||
            `${CLOUD_PROVIDERS[provider].name} returned no descriptors.`
        );
      }

      const descriptors = normalizeFastDescriptors(
        response.descriptors,
        state.currentAnalysisUsesCustomPrompt
      );
      state.cloudResults[provider] = {
        status: "success",
        descriptors,
        error: "",
        elapsedMs: response?.diagnostics?.elapsedMs ?? null
      };
      if (state.showMainSetup) {
        state.showMainSetup = false;
        state.firstRunSetupError = "";
      }
      logEvent(
        `cloud.${provider}.rendered`,
        {
          requestId,
          keywordCount: descriptors.keywords.length,
          colorCount: descriptors.colors.length,
          elapsedMs: response?.diagnostics?.elapsedMs ?? null
        },
        "Comparison updated"
      );
      refreshProviderComparison(image);
    } catch (error) {
      if (requestId !== state.requestId || state.selectedImage !== image) {
        logEvent(`cloud.${provider}.cancelled`, {
          requestId,
          ...errorDetails(error)
        });
        return;
      }
      const message = cloudErrorMessage(provider, error);
      state.cloudResults[provider] = {
        status: "error",
        descriptors: null,
        error: message,
        elapsedMs: null
      };
      logEvent(
        `cloud.${provider}.failed`,
        { requestId, ...errorDetails(error) },
        "Cloud model failed"
      );
      refreshProviderComparison(image);
    }
  }

  function runConfiguredCloudProviders(image, requestId) {
    if (state.apiKeysLocked) {
      return;
    }
    for (const provider of Object.keys(CLOUD_PROVIDERS)) {
      if (
        state.modelOutputs[provider] &&
        state.apiKeyConfigured[provider]
      ) {
        void runCloudProvider(provider, image, requestId);
      }
    }
  }

  function applyApiKeyStatus(
    configured = {},
    locked = false,
    needsMigration = false
  ) {
    state.apiKeysLocked = Boolean(locked);
    state.apiKeysNeedMigration = Boolean(needsMigration);
    for (const provider of Object.keys(CLOUD_PROVIDERS)) {
      const wasConfigured = state.apiKeyConfigured[provider];
      const isConfigured = Boolean(configured[provider]);
      state.apiKeyConfigured[provider] = isConfigured;
      const result = state.cloudResults[provider];
      if (!isConfigured) {
        state.cloudResults[provider] = {
          status: "needs-key",
          descriptors: null,
          error: "",
          elapsedMs: null
        };
      } else if (state.apiKeysLocked) {
        state.cloudResults[provider] = {
          status: "locked",
          descriptors: null,
          error: "",
          elapsedMs: null
        };
      } else if (
        result.status === "locked" ||
        (!wasConfigured && result.status === "needs-key")
      ) {
        state.cloudResults[provider] = {
          status: "waiting",
          descriptors: null,
          error: "",
          elapsedMs: null
        };
      }
    }
  }

  function applyModelOutputs(modelOutputs = {}) {
    const modelIds = globalThis.__eyewordTest
      ? ["local", "openai", "gemini"]
      : ["openai", "gemini"];
    const enabled = modelIds.filter(
      (model) => modelOutputs?.[model] === true
    );
    const selected =
      enabled.length === 1
        ? enabled[0]
        : enabled[0] || (globalThis.__eyewordTest ? "local" : "openai");
    state.modelOutputs.local = selected === "local";
    for (const model of modelIds) {
      state.modelOutputs[model] = model === selected;
    }
    for (const provider of Object.keys(CLOUD_PROVIDERS)) {
      if (!state.modelOutputs[provider]) {
        state.cloudResults[provider] = {
          status: "disabled",
          descriptors: null,
          error: "",
          elapsedMs: null
        };
      }
    }
  }

  async function verifyBackgroundRuntime() {
    try {
      const response = await chrome.runtime.sendMessage({
        type: "EYEWORD_GET_RUNTIME_INFO"
      });
      if (
        response?.ok &&
        response.version === BUILD_VERSION &&
        response.storageLocalAvailable
      ) {
        return;
      }
    } catch {
      // A missing receiver is the normal symptom of a stale service worker.
    }
    throw new Error(
      "Visualese was updated but Chrome is still running an older service worker. Open chrome://extensions, click Reload on Visualese, then reactivate it on this page."
    );
  }

  async function loadApiKeyStatus() {
    try {
      await verifyBackgroundRuntime();
      const response = await chrome.runtime.sendMessage({
        type: "EYEWORD_GET_API_KEY_STATUS"
      });
      if (!response?.ok) {
        throw new Error(response?.error || "Could not read API key status.");
      }
      state.keySettingsError = "";
      applyApiKeyStatus(
        response.configured,
        response.locked,
        response.needsMigration
      );
      applyModelOutputs(response.modelOutputs);
      state.showMainSetup =
        state.apiKeysLocked ||
        !Object.values(state.apiKeyConfigured).some(Boolean);
      state.customPrompt =
        typeof response.customPrompt === "string"
          ? response.customPrompt
          : "";
      if (globalThis.__eyewordTest && state.modelOutputs.local) {
        void warmModelSession({
          usesCustomPrompt: Boolean(state.customPrompt.trim()),
          announce: true
        }).catch(() => {});
      }
      logEvent("cloud.keys.status-loaded", {
        openaiConfigured: state.apiKeyConfigured.openai,
        geminiConfigured: state.apiKeyConfigured.gemini,
        locked: state.apiKeysLocked,
        needsMigration: state.apiKeysNeedMigration,
        modelOutputs: { ...state.modelOutputs },
        customPromptCharacters: state.customPrompt.length
      });
      if (panel.style.display !== "none") {
        renderPanelBody();
        renderSettingsView();
        requestAnimationFrame(() => positionPanel(state.selectedImage));
      }
      if (
        !state.apiKeysLocked &&
        state.selectedImageBlob &&
        state.selectedImage
      ) {
        runConfiguredCloudProviders(state.selectedImage, state.requestId);
      }
    } catch (error) {
      state.keySettingsError =
        error?.message || "Could not connect to Visualese's service worker.";
      logEvent("cloud.keys.status-failed", errorDetails(error));
      if (panel.style.display !== "none") {
        renderSettingsView();
      }
    }
  }

  async function saveApiKeys() {
    const keys = Object.fromEntries(
      Object.keys(CLOUD_PROVIDERS).map((provider) => [
        provider,
        settingsView
          .querySelector(`[data-eyeword-key="${provider}"]`)
          ?.value?.trim() || ""
      ])
    );
    const customPrompt =
      settingsView
        .querySelector("[data-eyeword-custom-prompt]")
        ?.value?.trim()
        .slice(0, 2000) || "";
    const passphrase =
      settingsView.querySelector("[data-eyeword-passphrase]")?.value || "";
    const modelOutputs = Object.fromEntries(
      ["openai", "gemini"].map((model) => [
        model,
        Boolean(
          settingsView.querySelector(
            `[data-eyeword-model-output="${model}"]`
          )?.checked
        )
      ])
    );
    modelOutputs.local = false;

    logEvent("cloud.keys.save-start", {
      providers: Object.entries(keys)
        .filter(([, key]) => Boolean(key))
        .map(([provider]) => provider),
      modelOutputs,
      customPromptCharacters: customPrompt.length
    });
    try {
      await verifyBackgroundRuntime();
      const response = await chrome.runtime.sendMessage({
        type: "EYEWORD_SET_API_KEYS",
        keys,
        passphrase,
        customPrompt,
        modelOutputs
      });
      if (!response?.ok) {
        throw new Error(response?.error || "Could not save API keys.");
      }
      state.keySettingsError = "";
      const previousPrompt = state.customPrompt;
      const previousModelOutputs = { ...state.modelOutputs };
      const previousApiKeyConfigured = {
        ...state.apiKeyConfigured
      };
      state.customPrompt =
        typeof response.customPrompt === "string"
          ? response.customPrompt
          : customPrompt;
      applyModelOutputs(response.modelOutputs || modelOutputs);
      applyApiKeyStatus(
        response.configured,
        response.locked,
        response.needsMigration
      );
      if (Object.values(state.apiKeyConfigured).some(Boolean)) {
        state.showMainSetup = false;
        state.firstRunSetupError = "";
      }
      renderPanelBody();
      renderSettingsView();
      requestAnimationFrame(() => positionPanel(state.selectedImage));
      logEvent("cloud.keys.saved", {
        openaiConfigured: state.apiKeyConfigured.openai,
        geminiConfigured: state.apiKeyConfigured.gemini,
        modelOutputs: { ...state.modelOutputs },
        customPromptCharacters: state.customPrompt.length
      });
      showToast("Settings saved");
      setSettingsOpen(false);
      const modelsChanged = ["openai", "gemini"].some(
        (model) =>
          previousModelOutputs[model] !== state.modelOutputs[model]
      );
      const keyAdded = ["openai", "gemini"].some(
        (provider) =>
          !previousApiKeyConfigured[provider] &&
          state.apiKeyConfigured[provider]
      );
      if (
        state.selectedImage &&
        (previousPrompt !== state.customPrompt || modelsChanged || keyAdded)
      ) {
        logEvent("analysis.settings-changed", {
          customPromptCharacters: state.customPrompt.length,
          modelOutputs: { ...state.modelOutputs }
        });
        selectImage(state.selectedImage);
      } else if (state.selectedImageBlob && state.selectedImage) {
        runConfiguredCloudProviders(state.selectedImage, state.requestId);
      }
    } catch (error) {
      state.keySettingsError =
        error?.message || "Could not save API keys.";
      logEvent("cloud.keys.save-failed", errorDetails(error));
      renderSettingsView();
      requestAnimationFrame(() => positionPanel(state.selectedImage));
      showToast(state.keySettingsError);
    }
  }

  async function saveFirstRunApiKey(setup) {
    const selectedInput = setup?.querySelector(
      "[data-eyeword-onboarding-model]:checked"
    );
    const provider = selectedInput?.dataset?.eyewordOnboardingModel;
    const apiKey =
      setup
        ?.querySelector(`[data-eyeword-onboarding-key="${provider}"]`)
        ?.value?.trim() || "";
    const passphrase =
      setup?.querySelector("[data-eyeword-onboarding-passphrase]")?.value ||
      "";
    if (!["openai", "gemini"].includes(provider) || !apiKey) {
      state.firstRunSetupError = "Enter an API key to continue.";
      renderPanelBody();
      requestAnimationFrame(() => positionPanel(state.selectedImage));
      return;
    }
    if (passphrase.length < 8) {
      state.firstRunSetupError =
        "Create a passphrase with at least 8 characters.";
      renderPanelBody();
      requestAnimationFrame(() => positionPanel(state.selectedImage));
      return;
    }

    const modelOutputs = {
      local: false,
      openai: provider === "openai",
      gemini: provider === "gemini"
    };
    state.firstRunSetupError = "";
    logEvent("cloud.first-run.save-start", { provider });

    try {
      await verifyBackgroundRuntime();
      const response = await chrome.runtime.sendMessage({
        type: "EYEWORD_SET_API_KEYS",
        keys: {
          openai: provider === "openai" ? apiKey : "",
          gemini: provider === "gemini" ? apiKey : ""
        },
        passphrase,
        customPrompt: state.customPrompt,
        modelOutputs
      });
      if (!response?.ok) {
        throw new Error(response?.error || "Could not save the API key.");
      }
      applyModelOutputs(response.modelOutputs || modelOutputs);
      applyApiKeyStatus(
        response.configured,
        response.locked,
        response.needsMigration
      );
      if (!state.apiKeyConfigured[provider]) {
        throw new Error("Could not save the API key.");
      }
      logEvent("cloud.first-run.saved", { provider });
      const selectedImage = state.selectedImage;
      if (selectedImage) {
        selectImage(selectedImage);
      }
    } catch (error) {
      state.firstRunSetupError =
        error?.message || "Could not save the API key.";
      logEvent("cloud.first-run.save-failed", {
        provider,
        ...errorDetails(error)
      });
      renderPanelBody();
      requestAnimationFrame(() => positionPanel(state.selectedImage));
    }
  }

  async function unlockApiKeys(container) {
    const passphrase =
      container?.querySelector(
        "[data-eyeword-onboarding-passphrase], [data-eyeword-passphrase]"
      )?.value || "";
    if (passphrase.length < 8) {
      const message = "Enter a passphrase with at least 8 characters.";
      if (container?.matches?.("[data-eyeword-first-run-setup]")) {
        state.firstRunSetupError = message;
        renderPanelBody();
      } else {
        state.keySettingsError = message;
        renderSettingsView();
      }
      requestAnimationFrame(() => positionPanel(state.selectedImage));
      return;
    }

    logEvent("cloud.keys.unlock-start", {
      needsMigration: state.apiKeysNeedMigration
    });
    try {
      await verifyBackgroundRuntime();
      const response = await chrome.runtime.sendMessage({
        type: "EYEWORD_UNLOCK_API_KEYS",
        passphrase
      });
      if (!response?.ok) {
        throw new Error(response?.error || "Could not unlock the API key.");
      }
      state.firstRunSetupError = "";
      state.keySettingsError = "";
      applyApiKeyStatus(
        response.configured,
        response.locked,
        response.needsMigration
      );
      renderPanelBody();
      renderSettingsView();
      setSettingsOpen(false);
      requestAnimationFrame(() => positionPanel(state.selectedImage));
      logEvent("cloud.keys.unlocked");
      showToast("API key unlocked");
      if (state.selectedImage) {
        selectImage(state.selectedImage);
      }
    } catch (error) {
      const message = error?.message || "Could not unlock the API key.";
      if (container?.matches?.("[data-eyeword-first-run-setup]")) {
        state.firstRunSetupError = message;
        renderPanelBody();
      } else {
        state.keySettingsError = message;
        renderSettingsView();
      }
      requestAnimationFrame(() => positionPanel(state.selectedImage));
      logEvent("cloud.keys.unlock-failed", errorDetails(error));
    }
  }

  async function forgetApiKeys() {
    logEvent("cloud.keys.forget-start");
    try {
      const response = await chrome.runtime.sendMessage({
        type: "EYEWORD_FORGET_API_KEYS"
      });
      if (!response?.ok) {
        throw new Error(response?.error || "Could not forget the API key.");
      }
      state.firstRunSetupError = "";
      state.keySettingsError = "";
      applyApiKeyStatus(
        response.configured,
        response.locked,
        response.needsMigration
      );
      state.showMainSetup = true;
      renderPanelBody();
      renderSettingsView();
      requestAnimationFrame(() => positionPanel(state.selectedImage));
      logEvent("cloud.keys.forgotten");
      showToast("Saved API key forgotten");
    } catch (error) {
      state.keySettingsError =
        error?.message || "Could not forget the API key.";
      renderSettingsView();
      logEvent("cloud.keys.forget-failed", errorDetails(error));
    }
  }

  async function persistModelOutputChange(input) {
    const model = input?.dataset?.eyewordModelOutput;
    if (!["openai", "gemini"].includes(model)) {
      return;
    }
    const previousModelOutputs = { ...state.modelOutputs };
    if (!input.checked) {
      renderSettingsView();
      return;
    }
    const nextModelOutputs = Object.fromEntries(
      ["openai", "gemini"].map((candidate) => [
        candidate,
        candidate === model
      ])
    );
    nextModelOutputs.local = false;

    applyModelOutputs(nextModelOutputs);
    renderPanelBody();
    renderSettingsView();
    logEvent("models.output-toggled", {
      model,
      enabled: state.modelOutputs[model],
      modelOutputs: { ...state.modelOutputs }
    });

    try {
      await verifyBackgroundRuntime();
      const response = await chrome.runtime.sendMessage({
        type: "EYEWORD_SET_MODEL_OUTPUTS",
        modelOutputs: nextModelOutputs
      });
      if (!response?.ok) {
        throw new Error(
          response?.error || "Could not save the model-output choice."
        );
      }
      applyModelOutputs(response.modelOutputs || nextModelOutputs);
      renderPanelBody();
      renderSettingsView();
      logEvent("models.output-saved", {
        model,
        enabled: state.modelOutputs[model],
        modelOutputs: { ...state.modelOutputs }
      });
    } catch (error) {
      applyModelOutputs(previousModelOutputs);
      renderPanelBody();
      renderSettingsView();
      logEvent("models.output-save-failed", {
        model,
        ...errorDetails(error)
      });
      showToast(
        error?.message || "Could not save the model-output choice."
      );
    }
  }

  async function clearApiKey(provider) {
    logEvent("cloud.keys.clear-start", { provider });
    try {
      const response = await chrome.runtime.sendMessage({
        type: "EYEWORD_CLEAR_API_KEY",
        provider
      });
      if (!response?.ok) {
        throw new Error(response?.error || "Could not clear the API key.");
      }
      applyApiKeyStatus(
        response.configured,
        response.locked,
        response.needsMigration
      );
      if (!Object.values(state.apiKeyConfigured).some(Boolean)) {
        state.showMainSetup = true;
      }
      renderPanelBody();
      renderSettingsView();
      requestAnimationFrame(() => positionPanel(state.selectedImage));
      logEvent("cloud.keys.cleared", { provider });
      showToast(`${CLOUD_PROVIDERS[provider].name} key cleared`);
    } catch (error) {
      logEvent("cloud.keys.clear-failed", {
        provider,
        ...errorDetails(error)
      });
      showToast(error?.message || "Could not clear the API key");
    }
  }

  function loadingMarkup(_image, message, progress = null) {
    const progressMarkup =
      progress === null
        ? ""
        : `<div class="progress" aria-hidden="true" data-slot="progress"><span style="width:${Math.max(
            4,
            Math.min(100, progress)
          )}%"></span></div>`;

    return `
      <p class="provider-state loading-dots" role="status">${escapeHtml(
        message
      )}</p>
      ${progressMarkup}
    `;
  }

  function unavailableMarkup(_image, message) {
    return `
      <p class="provider-state error">${escapeHtml(message)}</p>
    `;
  }

  function descriptorMarkup(_image, descriptors) {
    const chips = descriptors.keywords
      .map(
        (term) =>
          `<span class="chip" data-slot="badge">${escapeHtml(term)}</span>`
      )
      .join("");

    return `
      <div class="provider-chips chips">${chips}</div>
      ${colorPaletteMarkup(descriptors.colors)}
    `;
  }

  function hideToast() {
    clearTimeout(state.toastTimer);
    state.toastTimer = 0;
    state.activationToastVisible = false;
    toast.dataset.activation = "false";
    toast.style.display = "none";
  }

  function showToast(
    message,
    { ready = false, persistent = false } = {}
  ) {
    if (state.activationToastVisible && !persistent) {
      return;
    }
    clearTimeout(state.toastTimer);
    state.toastTimer = 0;
    toast.replaceChildren();
    if (ready) {
      const readyDot = document.createElement("span");
      readyDot.className = "toast-ready-dot";
      readyDot.setAttribute("aria-hidden", "true");
      toast.append(readyDot);
    }
    const messageNode = document.createElement("span");
    messageNode.textContent = message;
    toast.append(messageNode);
    toast.dataset.activation = String(persistent);
    toast.style.display = "flex";
    state.activationToastVisible = persistent;
    if (persistent) {
      return;
    }
    state.toastTimer = window.setTimeout(() => {
      toast.style.display = "none";
      state.toastTimer = 0;
    }, 2600);
  }

  function updateSelectedPanel(image, markup) {
    if (state.selectedImage !== image) {
      return;
    }

    state.localMarkup = markup;
    renderPanelBody();
    requestAnimationFrame(() => positionPanel(image));
  }

  function refreshProviderComparison(image) {
    if (state.selectedImage !== image) {
      return;
    }
    renderPanelBody();
    requestAnimationFrame(() => positionPanel(image));
  }

  function destroySession(session) {
    try {
      session?.destroy?.();
    } catch {
      // A session may already have been destroyed by an aborted operation.
    }
  }

  function stopCurrentAnalysis() {
    state.requestId += 1;
    clearSlowNotice();

    if (state.abortController) {
      logEvent("analysis.abort-requested", { requestId: state.requestId - 1 });
      state.abortController.abort();
      state.abortController = null;
    }

    if (state.session) {
      logEvent("model.clone-destroyed", { reason: "analysis stopped" });
      destroySession(state.session);
      state.session = null;
    }
  }

  async function warmModelSession({
    announce = false,
    usesCustomPrompt = false
  } = {}) {
    const sessionKey = usesCustomPrompt
      ? "customBaseSession"
      : "baseSession";
    const promiseKey = usesCustomPrompt
      ? "customBaseSessionPromise"
      : "baseSessionPromise";
    const promptMode = usesCustomPrompt ? "custom-verbatim" : "default";

    if (state[sessionKey]) {
      logEvent("model.warm-cache-hit", { promptMode }, "Model ready");
      return state[sessionKey];
    }
    if (state[promiseKey]) {
      logEvent(
        "model.warm-await-existing",
        { promptMode },
        "Waiting for model"
      );
      return state[promiseKey];
    }
    if (!("LanguageModel" in globalThis)) {
      logEvent(
        "model.api-missing",
        {},
        "Model unsupported"
      );
      throw new DOMException(
        "Chrome's on-device image description API is not supported in this browser version or context.",
        "NotSupportedError"
      );
    }

    const warmingPromise = (async () => {
      state.modelStatus = "checking";
      logEvent("model.availability-check-start", {}, "Checking model");
      const availability = await LanguageModel.availability(modelOptions);
      logEvent(
        "model.availability-check-complete",
        { availability },
        `Model ${availability}`
      );
      if (availability === "unavailable") {
        state.modelStatus = "unavailable";
        throw new DOMException(
          "Chrome's on-device model is unavailable on this device.",
          "NotSupportedError"
        );
      }

      state.modelStatus =
        availability === "downloadable" || availability === "downloading"
          ? "downloading"
          : "warming";
      if (announce) {
        showToast(
          state.modelStatus === "downloading"
            ? "Visualese is downloading Chrome's on-device model"
            : "Visualese is warming up"
        );
      }

      logEvent(
        "model.create-start",
        { availability, promptMode },
        state.modelStatus === "downloading"
          ? "Downloading model"
          : "Warming model"
      );
      const createOptions = {
        ...modelOptions,
        monitor(monitor) {
          monitor.addEventListener("downloadprogress", (event) => {
            const percent = Math.round(event.loaded * 100);
            state.modelStatus = "downloading";
            state.modelDownloadProgress = percent;
            logEvent(
              "model.download-progress",
              { percent },
              `Downloading model ${percent}%`
            );
            if (
              state.selectedImage &&
              !state.fastDescriptors &&
              state.abortController
            ) {
              updateSelectedPanel(
                state.selectedImage,
                loadingMarkup(
                  state.selectedImage,
                  `Downloading Chrome's model — ${percent}%`,
                  percent
                )
              );
            }
          });
        }
      };
      if (!usesCustomPrompt) {
        createOptions.initialPrompts = [
          { role: "system", content: systemPrompt }
        ];
      }
      const session = await LanguageModel.create(createOptions);

      if (state.destroyed) {
        destroySession(session);
        throw new DOMException("Visualese was removed.", "AbortError");
      }

      state[sessionKey] = session;
      state.modelStatus = "ready";
      state.modelDownloadProgress = null;
      logEvent("model.create-complete", { promptMode }, "Model ready");
      if (announce && state.active) {
        showToast("Visualese is ready · Click an image", { ready: true });
      }
      return session;
    })();

    state[promiseKey] = warmingPromise;
    try {
      return await warmingPromise;
    } catch (error) {
      logEvent(
        "model.warm-failed",
        { promptMode, ...errorDetails(error) },
        "Model failed"
      );
      if (state[promiseKey] === warmingPromise) {
        state[promiseKey] = null;
      }
      throw error;
    }
  }

  async function cloneWarmSession(signal, usesCustomPrompt = false) {
    const sessionKey = usesCustomPrompt
      ? "customBaseSession"
      : "baseSession";
    const promiseKey = usesCustomPrompt
      ? "customBaseSessionPromise"
      : "baseSessionPromise";
    const promptMode = usesCustomPrompt ? "custom-verbatim" : "default";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      logEvent(
        "model.clone-start",
        { attempt: attempt + 1, promptMode },
        "Preparing analysis"
      );
      const baseSession = await warmModelSession({ usesCustomPrompt });
      if (signal.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }

      try {
        if (typeof baseSession.clone !== "function") {
          throw new DOMException(
            "This Chrome version cannot reuse the on-device model session.",
            "NotSupportedError"
          );
        }
        const clone = await baseSession.clone({ signal });
        logEvent(
          "model.clone-complete",
          { attempt: attempt + 1, promptMode },
          "Analysis ready"
        );
        return clone;
      } catch (error) {
        logEvent("model.clone-failed", {
          attempt: attempt + 1,
          promptMode,
          ...errorDetails(error)
        });
        if (
          attempt === 0 &&
          !signal.aborted &&
          error?.name === "InvalidStateError"
        ) {
          destroySession(state[sessionKey]);
          state[sessionKey] = null;
          state[promiseKey] = null;
          continue;
        }
        throw error;
      }
    }

    throw new DOMException(
      "Chrome could not prepare an image-analysis session.",
      "InvalidStateError"
    );
  }

  function analysisErrorMessage(error) {
    const messages = {
      EncodingError:
        "Chrome could not encode the selected visual. Try another frame or image.",
      InvalidStateError:
        "The selected visual changed or Chrome's model became unavailable. Pause the video or select the image again.",
      NetworkError:
        "Chrome could not download its on-device model. Check the connection and try again.",
      NotAllowedError:
        "Visualese needs permission to read this image's original source. Select it again and allow that image host.",
      NotReadableError:
        "Chrome could not read the full-size image or capture the paused video/GIF frame. Protected ordinary image sources are not cropped as a fallback.",
      NotSupportedError:
        "Chrome's on-device image model is not supported on this device or browser version.",
      SecurityError:
        "Chrome blocked access to the selected visual.",
      TypeError:
        "This image does not expose a fetchable full-size source.",
      TimeoutError:
        "Chrome took too long to finish this step. Try selecting the visual again."
    };
    return (
      messages[error?.name] ||
      "Chrome could not analyze this visual. Try selecting it again."
    );
  }

  async function describeImage(image) {
    stopCurrentAnalysis();
    const requestId = state.requestId;
    const analysisPrompt = buildAnalysisPrompt();
    const analysisSystemPrompt = buildAnalysisSystemPrompt();
    const analysisResponseSchema = buildAnalysisResponseSchema();
    const usesCustomPrompt = Boolean(state.customPrompt.trim());
    state.currentAnalysisPrompt = analysisPrompt;
    state.currentAnalysisSystemPrompt = analysisSystemPrompt;
    state.currentResponseSchema = analysisResponseSchema;
    state.currentAnalysisUsesCustomPrompt = usesCustomPrompt;
    const controller = new AbortController();
    state.abortController = controller;
    state.selectedImageBlob = null;
    state.fastDescriptors = null;
    let imageBlobPromise = null;
    logEvent(
      "analysis.start",
      {
        requestId,
        visualType: visualType(image),
        imageWidth: Math.round(image.getBoundingClientRect().width),
        imageHeight: Math.round(image.getBoundingClientRect().height)
      },
      "Starting analysis"
    );
    logEvent("analysis.prompt-prepared", {
      systemPrompt: analysisSystemPrompt,
      userPrompt: analysisPrompt,
      customPromptApplied: usesCustomPrompt,
      responseMinItems:
        analysisResponseSchema.properties.keywords.minItems,
      responseMaxItems:
        analysisResponseSchema.properties.keywords.maxItems
    });
    startSlowNotice(
      image,
      requestId,
      !state.modelOutputs.local
        ? "Still preparing the selected visual for cloud models"
        : image instanceof HTMLVideoElement
        ? "Still capturing the paused frame and preparing Chrome's model"
        : isGifImage(image)
        ? "Still capturing the paused GIF frame and preparing Chrome's model"
        : "Still loading the full image and preparing Chrome's model"
    );

    if (!state.modelOutputs.local) {
      updateSelectedPanel(image, "");
      const hasConfiguredCloudOutput = Object.keys(CLOUD_PROVIDERS).some(
        (provider) =>
          !state.apiKeysLocked &&
          state.modelOutputs[provider] &&
          state.apiKeyConfigured[provider]
      );
      if (!hasConfiguredCloudOutput) {
        clearSlowNotice();
        state.abortController = null;
        return;
      }
      try {
        const imageBlob = await prepareSelectedVisual(
          image,
          controller.signal
        );
        if (requestId !== state.requestId) {
          return;
        }
        state.selectedImageBlob = imageBlob;
        if (image instanceof HTMLVideoElement || isGifImage(image)) {
          state.selectedImageDataUrl = await blobToDataUrl(imageBlob);
        }
        runConfiguredCloudProviders(image, requestId);
      } catch (error) {
        if (requestId === state.requestId && error?.name !== "AbortError") {
          logEvent("cloud.full-source-unavailable", {
            requestId,
            ...errorDetails(error)
          });
        }
      } finally {
        clearSlowNotice();
        if (requestId === state.requestId) {
          state.abortController = null;
        }
      }
      return;
    }

    if (!("LanguageModel" in globalThis)) {
      clearSlowNotice();
      updateSelectedPanel(
        image,
        unavailableMarkup(
          image,
          "Chrome's on-device image description API is not supported in this browser version or context."
        )
      );
      try {
        const imageBlob = await prepareSelectedVisual(
          image,
          controller.signal
        );
        if (requestId !== state.requestId) {
          return;
        }
        state.selectedImageBlob = imageBlob;
        if (image instanceof HTMLVideoElement || isGifImage(image)) {
          state.selectedImageDataUrl = await blobToDataUrl(imageBlob);
        }
        runConfiguredCloudProviders(image, requestId);
      } catch (error) {
        if (requestId === state.requestId && error?.name !== "AbortError") {
          logEvent("cloud.full-source-unavailable", {
            requestId,
            ...errorDetails(error)
          });
        }
      } finally {
        if (requestId === state.requestId) {
          state.abortController = null;
        }
      }
      return;
    }

    try {
      if (state.modelStatus === "downloading") {
        const percent = state.modelDownloadProgress || 4;
        updateSelectedPanel(
          image,
          loadingMarkup(
            image,
            `Downloading Chrome's model — ${percent}%`,
            percent
          )
        );
      } else {
        updateSelectedPanel(
          image,
          loadingMarkup(image, visualLoadingMessage(image))
        );
      }

      imageBlobPromise = prepareSelectedVisual(image, controller.signal);
      void imageBlobPromise.catch(() => {});
      const session = await cloneWarmSession(
        controller.signal,
        usesCustomPrompt
      );
      if (requestId !== state.requestId) {
        destroySession(session);
        return;
      }

      state.session = session;
      const imageBlob = await imageBlobPromise;
      state.selectedImageBlob = imageBlob;
      if (image instanceof HTMLVideoElement || isGifImage(image)) {
        state.selectedImageDataUrl = await blobToDataUrl(imageBlob);
      }
      runConfiguredCloudProviders(image, requestId);
      logEvent("analysis.inputs-ready", {
        requestId,
        blobBytes: imageBlob.size
      });
      updateSelectedPanel(image, loadingMarkup(image, "Finding precise terms"));
      logEvent(
        "model.prompt-start",
        {
          requestId,
          type: "fast",
          descriptorProfile: DESCRIPTOR_PROFILE
        },
        "Generating descriptors"
      );
      startSlowNotice(
        image,
        requestId,
        "Chrome's model is still generating style descriptors"
      );
      const result = await withTimeout(
        session.prompt(
          [
            {
              role: "user",
              content: [
                { type: "text", value: analysisPrompt },
                { type: "image", value: imageBlob }
              ]
            }
          ],
          {
            responseConstraint: analysisResponseSchema,
            omitResponseConstraintInput: true,
            signal: controller.signal
          }
        ),
        PROMPT_TIMEOUT_MS,
        "Chrome's model did not return descriptors within 90 seconds.",
        controller.signal
      );
      clearSlowNotice();
      logEvent("model.prompt-complete", {
        requestId,
        type: "fast",
        responseCharacters: result.length
      });

      if (requestId !== state.requestId) {
        destroySession(session);
        return;
      }

      const descriptors = normalizeFastDescriptors(
        JSON.parse(result),
        usesCustomPrompt
      );
      state.fastDescriptors = descriptors;
      updateSelectedPanel(image, descriptorMarkup(image, descriptors));
      logEvent(
        "analysis.rendered",
        {
          requestId,
          keywordCount: descriptors.keywords.length,
          colorCount: descriptors.colors.length
        },
        "Complete"
      );
      destroySession(session);
      state.session = null;
      state.abortController = null;
    } catch (error) {
      clearSlowNotice();
      if (requestId !== state.requestId || error?.name === "AbortError") {
        logEvent("analysis.cancelled", {
          requestId,
          ...errorDetails(error)
        });
        return;
      }
      if (imageBlobPromise) {
        await imageBlobPromise.catch(() => {});
      }

      logEvent(
        "analysis.failed",
        { requestId, ...errorDetails(error) },
        "Analysis failed"
      );
      updateSelectedPanel(
        image,
        unavailableMarkup(image, analysisErrorMessage(error))
      );
      destroySession(state.session);
      state.session = null;
      state.abortController = null;
    }
  }

  function selectImage(image) {
    state.hoveredImage = null;
    state.hoverSuppressedImage = image;
    hideHoverUi();
    hideToast();
    clearFrozenGif();
    logEvent("selection.accepted", {
      visualType: visualType(image),
      width: Math.round(image.getBoundingClientRect().width),
      height: Math.round(image.getBoundingClientRect().height)
    });
    resetCloudResults();
    showPanel(
      image,
      state.modelOutputs.local
        ? loadingMarkup(image, visualLoadingMessage(image))
        : ""
    );
    scheduleSelectedOutline(image);
    describeImage(image);
  }

  function onPointerMove(event) {
    if (!state.active) {
      return;
    }

    const image = getVisualFromEvent(event);
    if (image && image === state.hoverSuppressedImage) {
      state.hoveredImage = null;
      hideHoverUi();
      return;
    }
    if (
      state.hoverSuppressedImage &&
      isUsableVisual(image) &&
      image !== state.hoverSuppressedImage
    ) {
      state.hoverSuppressedImage = null;
    }

    if (image === state.hoveredImage) {
      if (image) {
        scheduleHoverPosition(image);
      }
      return;
    }

    state.hoveredImage = image;
    if (isUsableVisual(image)) {
      logEvent(
        "hover.visual-detected",
        {
          visualType: visualType(image),
          width: Math.round(image.getBoundingClientRect().width),
          height: Math.round(image.getBoundingClientRect().height)
        },
        image instanceof HTMLVideoElement
          ? "Paused frame ready to select"
          : isGifImage(image)
          ? "GIF ready to pause and select"
          : "Image ready to select"
      );
      scheduleHoverPosition(image);
    } else {
      if (image) {
        logEvent("hover.visual-ignored", {
          visualType:
            image instanceof HTMLVideoElement ? "video" : "image",
          reason:
            image instanceof HTMLVideoElement && !image.paused
              ? "Video is playing"
              : "Visual is unavailable, too small, or outside the viewport"
        });
      }
      hideHoverUi();
    }
  }

  function onPointerLeave() {
    state.hoveredImage = null;
    hideHoverUi();
  }

  function onClick(event) {
    if (!state.active) {
      return;
    }

    const image = getVisualFromEvent(event);
    if (!isUsableVisual(image)) {
      return;
    }

    logEvent("click.visual-intercepted", {
      visualType: visualType(image),
      defaultPreventedBeforeEyeword: event.defaultPrevented
    });
    event.preventDefault();
    event.stopImmediatePropagation();
    selectImage(image);
  }

  function onKeyDown(event) {
    if (event.key === "Escape" && state.active) {
      deactivate();
    }
  }

  function clampDraggedPanelPosition(left, top) {
    const margin = 8;
    const maxLeft = Math.max(
      margin,
      window.innerWidth - panel.offsetWidth - margin
    );
    const maxTop = Math.max(
      margin,
      window.innerHeight - panel.offsetHeight - margin
    );
    return {
      left: Math.min(Math.max(margin, left), maxLeft),
      top: Math.min(Math.max(margin, top), maxTop)
    };
  }

  function onPanelDragStart(event) {
    if (
      !event.isPrimary ||
      (event.pointerType === "mouse" && event.button !== 0) ||
      event.target.closest?.("button")
    ) {
      return;
    }
    const rect = panel.getBoundingClientRect();
    state.panelPosition = { left: rect.left, top: rect.top };
    state.panelDrag = {
      pointerId: event.pointerId,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top
    };
    panel.dataset.dragging = "true";
    panelHeader.setPointerCapture(event.pointerId);
    event.preventDefault();
    logEvent("panel.drag-start", {
      left: Math.round(rect.left),
      top: Math.round(rect.top)
    });
  }

  function onPanelDragMove(event) {
    if (
      !state.panelDrag ||
      event.pointerId !== state.panelDrag.pointerId
    ) {
      return;
    }
    state.panelPosition = clampDraggedPanelPosition(
      event.clientX - state.panelDrag.offsetX,
      event.clientY - state.panelDrag.offsetY
    );
    positionPanel(state.selectedImage);
    event.preventDefault();
  }

  function finishPanelDrag(event) {
    if (
      !state.panelDrag ||
      event.pointerId !== state.panelDrag.pointerId
    ) {
      return;
    }
    try {
      panelHeader.releasePointerCapture(event.pointerId);
    } catch {
      // Pointer capture may already have ended during browser cancellation.
    }
    state.panelDrag = null;
    panel.dataset.dragging = "false";
    event.preventDefault();
    logEvent("panel.drag-complete", {
      left: Math.round(state.panelPosition?.left ?? 0),
      top: Math.round(state.panelPosition?.top ?? 0)
    });
  }

  function onViewportChange() {
    if (!state.active) {
      return;
    }

    if (state.frozenGif) {
      positionFrozenGif();
    }
    if (state.hoveredImage) {
      scheduleHoverPosition(state.hoveredImage);
    }
    if (state.selectedImage) {
      scheduleSelectedOutline(state.selectedImage);
    }
  }

  function activate() {
    if (state.active) {
      logEvent("extension.activate-skipped", { reason: "already active" });
      return;
    }

    state.active = true;
    applyWebsiteTheme("activation");
    host.style.display = "block";
    document.documentElement.classList.add(ACTIVE_CLASS);
    document.addEventListener("pointermove", onPointerMove, true);
    document.addEventListener("pointerleave", onPointerLeave, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onViewportChange, true);
    window.addEventListener("resize", onViewportChange);
    startWebsiteThemeWatchers();
    logEvent(
      "extension.activated",
      {
        imageCount: document.images.length
      },
      "Active — hover an image"
    );
    showToast("Visualese is on. Hover & click to describe.", {
      ready: true,
      persistent: true
    });
    void loadApiKeyStatus();
  }

  function deactivate() {
    if (!state.active) {
      logEvent("extension.deactivate-skipped", { reason: "already inactive" });
      return;
    }

    logEvent("extension.deactivating", {}, "Turning off");
    state.active = false;
    state.hoveredImage = null;
    state.hoverSuppressedImage = null;
    hideToast();
    stopWebsiteThemeWatchers();
    host.style.display = "none";
    document.documentElement.classList.remove(ACTIVE_CLASS);
    hideHoverUi();
    hideSelectedOutline();
    setSettingsOpen(false);
    panel.style.display = "none";
    state.panelPosition = null;
    clearFrozenGif();
    if (state.panelDrag) {
      try {
        panelHeader.releasePointerCapture(state.panelDrag.pointerId);
      } catch {
        // Pointer capture may already have ended.
      }
    }
    state.panelDrag = null;
    panel.dataset.dragging = "false";
    document.removeEventListener("pointermove", onPointerMove, true);
    document.removeEventListener("pointerleave", onPointerLeave, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("scroll", onViewportChange, true);
    window.removeEventListener("resize", onViewportChange);
    stopCurrentAnalysis();
    state.selectedImage = null;
    state.hoverSuppressedImage = null;
    state.selectedImageBlob = null;
    state.selectedImageDataUrl = null;
    state.fastDescriptors = null;
    state.localMarkup = "";
    logEvent("extension.deactivated", {}, "Off");
  }

  function toggle() {
    if (state.active) {
      deactivate();
    } else {
      activate();
    }
  }

  function destroy() {
    logEvent("extension.destroying");
    deactivate();
    state.destroyed = true;
    stopCurrentAnalysis();
    destroySession(state.baseSession);
    state.baseSession = null;
    state.baseSessionPromise = null;
    destroySession(state.customBaseSession);
    state.customBaseSession = null;
    state.customBaseSessionPromise = null;
    host.remove();
    pageStyle.remove();
    if (globalThis[INSTANCE_KEY]?.version === BUILD_VERSION) {
      delete globalThis[INSTANCE_KEY];
    }
  }

  panelHeader.addEventListener("pointerdown", onPanelDragStart);
  panelHeader.addEventListener("pointermove", onPanelDragMove);
  panelHeader.addEventListener("pointerup", finishPanelDrag);
  panelHeader.addEventListener("pointercancel", finishPanelDrag);

  closeButton.addEventListener("click", () => {
    logEvent("panel.closed", {}, "Active — hover an image");
    stopCurrentAnalysis();
    setSettingsOpen(false);
    panel.style.display = "none";
    state.panelPosition = null;
    hideSelectedOutline();
    clearFrozenGif();
    state.selectedImage = null;
    state.hoverSuppressedImage = null;
    state.selectedImageBlob = null;
    state.selectedImageDataUrl = null;
    state.fastDescriptors = null;
    state.localMarkup = "";
  });

  settingsButton.addEventListener("click", () => {
    const open = !state.settingsOpen;
    logEvent("settings.toggled", { open });
    setSettingsOpen(open);
  });

  homeButton.addEventListener("click", () => {
    if (!state.settingsOpen) {
      return;
    }
    logEvent("settings.closed-from-title");
    setSettingsOpen(false);
  });

  panel.addEventListener("click", (event) => {
    const unlockFirstRunButton = event.target.closest?.(
      "[data-eyeword-unlock-first-run-keys]"
    );
    if (unlockFirstRunButton) {
      void unlockApiKeys(
        unlockFirstRunButton.closest("[data-eyeword-first-run-setup]")
      );
      return;
    }

    const unlockKeysButton = event.target.closest?.(
      "[data-eyeword-unlock-keys]"
    );
    if (unlockKeysButton) {
      void unlockApiKeys(settingsView);
      return;
    }

    const forgetKeysButton = event.target.closest?.(
      "[data-eyeword-forget-keys]"
    );
    if (forgetKeysButton) {
      void forgetApiKeys();
      return;
    }

    const saveFirstRunButton = event.target.closest?.(
      "[data-eyeword-save-first-run-key]"
    );
    if (saveFirstRunButton) {
      void saveFirstRunApiKey(
        saveFirstRunButton.closest("[data-eyeword-first-run-setup]")
      );
      return;
    }

    const saveKeysButton = event.target.closest?.(
      "[data-eyeword-save-keys]"
    );
    if (saveKeysButton) {
      void saveApiKeys();
      return;
    }

    const clearKeyButton = event.target.closest?.(
      "[data-eyeword-clear-key]"
    );
    if (clearKeyButton) {
      void clearApiKey(clearKeyButton.dataset.eyewordClearKey);
      return;
    }

    const providerButton = event.target.closest?.(
      "[data-eyeword-run-provider]"
    );
    if (providerButton) {
      const provider = providerButton.dataset.eyewordRunProvider;
      if (!state.apiKeyConfigured[provider]) {
        state.cloudResults[provider] = {
          status: "error",
          descriptors: null,
          error: "Open settings and add an API key first.",
          elapsedMs: null
        };
        refreshProviderComparison(state.selectedImage);
        return;
      }
      if (state.apiKeysLocked) {
        state.showMainSetup = true;
        renderPanelBody();
        requestAnimationFrame(() => positionPanel(state.selectedImage));
        return;
      }
      logEvent("cloud.provider-run-clicked", {
        provider,
        requestId: state.requestId
      });
      void runCloudProvider(provider, state.selectedImage, state.requestId);
      return;
    }

  });

  panel.addEventListener("change", (event) => {
    const onboardingModelInput = event.target.closest?.(
      "[data-eyeword-onboarding-model]"
    );
    if (onboardingModelInput?.checked) {
      const setup = onboardingModelInput.closest(
        "[data-eyeword-first-run-setup]"
      );
      for (const keyRow of setup?.querySelectorAll(
        "[data-eyeword-onboarding-key-row]"
      ) || []) {
        keyRow.hidden =
          keyRow.dataset.eyewordOnboardingKeyRow !==
          onboardingModelInput.dataset.eyewordOnboardingModel;
      }
      return;
    }

    const modelOutputInput = event.target.closest?.(
      "[data-eyeword-model-output]"
    );
    if (modelOutputInput) {
      void persistModelOutputChange(modelOutputInput);
    }
  });

  globalThis[INSTANCE_KEY] = {
    version: BUILD_VERSION,
    toggle,
    activate,
    deactivate,
    destroy,
    getDiagnostics() {
      return {
        version: BUILD_VERSION,
        descriptorProfile: DESCRIPTOR_PROFILE,
        active: state.active,
        currentStage: state.currentStage,
        modelStatus: state.modelStatus,
        pageTheme: state.pageTheme,
        extensionTheme: state.extensionTheme,
        themeSource: state.themeSource,
        modelOutputs: { ...state.modelOutputs },
        apiKeysLocked: state.apiKeysLocked,
        apiKeysNeedMigration: state.apiKeysNeedMigration,
        cloudModels: Object.fromEntries(
          Object.entries(state.cloudResults).map(([provider, result]) => [
            provider,
            {
              status: result.status,
              elapsedMs: result.elapsedMs
            }
          ])
        ),
        selectedImage: Boolean(state.selectedImage),
        entries: state.logs.map((entry) => ({ ...entry }))
      };
    }
  };

  activate();
})();

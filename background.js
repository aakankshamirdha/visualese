const RESTRICTED_PROTOCOLS = [
  "about:",
  "chrome:",
  "chrome-extension:",
  "devtools:",
  "edge:",
  "view-source:"
];
const CLOUD_REQUEST_TIMEOUT_MS = 45_000;
const BUILD_VERSION = "1.0.1";
const MAX_ANALYSIS_EDGE = 768;
const MAX_SOURCE_IMAGE_BYTES = 25 * 1024 * 1024;
const CLOUD_KEYS_STORAGE_KEY = "visualeseCloudApiKeys";
const LEGACY_CLOUD_KEYS_STORAGE_KEY = "eyewordCloudApiKeys";
const ENCRYPTED_CLOUD_KEYS_STORAGE_KEY = "eyewordEncryptedCloudApiKeys";
const UNLOCKED_CLOUD_KEYS_STORAGE_KEY = "eyewordUnlockedCloudApiKeys";
const CUSTOM_PROMPT_STORAGE_KEY = "eyewordCustomPrompt";
const CUSTOM_PROMPT_RESTORATION_KEY = "visualeseCustomPromptRestoredV1";
const MODEL_OUTPUTS_STORAGE_KEY = "eyewordModelOutputs";
const MODEL_IDS = ["openai", "gemini"];
const MAX_CUSTOM_PROMPT_CHARACTERS = 2_000;
const KEY_ENCRYPTION_VERSION = 1;
const KEY_DERIVATION_ITERATIONS = 250_000;
const MIN_PASSPHRASE_CHARACTERS = 8;
const KEY_ENCRYPTION_CONTEXT = "Visualese cloud API keys v1";
const DEFAULT_CUSTOM_PROMPT = `
Describe the image in 4 to 5 terms using technical language used by graphic designers, architects, cinematographers etc. Or mention the real life material used in the graphic like pen type (ink, gel, ball point etc) or paper type (vellum, textured etc). Each term should be 2-3 words. No longer than that. Don't be scared to use technical terminology. The goal here is to tell users about the specifics of the image they have selected and introduce them to technical ways of describing that image precisely.

Additionally make sure if you're using terms to describe colors and shades, you use specific terms like wheat or cobalt depending on the shade instead of broad color terms like brown or blue.
`.trim();
const cloudRequestControllers = new Map();

function logBackground(event, details = {}) {
  console.info(`[Visualese:background] ${event}`, details);
}

function isRestrictedPage(url = "") {
  return RESTRICTED_PROTOCOLS.some((protocol) => url.startsWith(protocol));
}

function normalizeCloudApiKeys(keys) {
  return {
    openai: typeof keys?.openai === "string" ? keys.openai : "",
    gemini: typeof keys?.gemini === "string" ? keys.gemini : ""
  };
}

function configuredCloudApiKeys(keys) {
  const normalized = normalizeCloudApiKeys(keys);
  return {
    openai: Boolean(normalized.openai),
    gemini: Boolean(normalized.gemini)
  };
}

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value) {
  const decoded = atob(value);
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}

async function getPlaintextCloudApiKeys() {
  const [stored, legacyLocal, legacySession] = await Promise.all([
    chrome.storage.local.get(CLOUD_KEYS_STORAGE_KEY),
    chrome.storage.local.get(LEGACY_CLOUD_KEYS_STORAGE_KEY),
    chrome.storage.session.get(LEGACY_CLOUD_KEYS_STORAGE_KEY)
  ]);
  const source = [
    stored?.[CLOUD_KEYS_STORAGE_KEY],
    legacyLocal?.[LEGACY_CLOUD_KEYS_STORAGE_KEY],
    legacySession?.[LEGACY_CLOUD_KEYS_STORAGE_KEY]
  ].find((value) => value && typeof value === "object");
  return normalizeCloudApiKeys(source);
}

async function getEncryptedCloudApiKeys() {
  const stored = await chrome.storage.local.get(
    ENCRYPTED_CLOUD_KEYS_STORAGE_KEY
  );
  const payload = stored?.[ENCRYPTED_CLOUD_KEYS_STORAGE_KEY];
  return payload && typeof payload === "object" ? payload : null;
}

async function getUnlockedCloudApiKeys() {
  const stored = await chrome.storage.session.get(
    UNLOCKED_CLOUD_KEYS_STORAGE_KEY
  );
  const unlocked = stored?.[UNLOCKED_CLOUD_KEYS_STORAGE_KEY];
  if (!unlocked || typeof unlocked !== "object") return null;
  if (typeof unlocked.key !== "string" || !unlocked.key) return null;
  return {
    key: unlocked.key,
    keys: normalizeCloudApiKeys(unlocked.keys)
  };
}

async function deriveCloudEncryptionKey(passphrase, salt, extractable) {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt,
      iterations: KEY_DERIVATION_ITERATIONS
    },
    material,
    { name: "AES-GCM", length: 256 },
    extractable,
    ["encrypt", "decrypt"]
  );
}

async function importCloudEncryptionKey(encodedKey) {
  return crypto.subtle.importKey(
    "raw",
    base64ToBytes(encodedKey),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"]
  );
}

async function rememberUnlockedCloudApiKeys(keys, encryptionKey) {
  const exportedKey = new Uint8Array(
    await crypto.subtle.exportKey("raw", encryptionKey)
  );
  await chrome.storage.session.set({
    [UNLOCKED_CLOUD_KEYS_STORAGE_KEY]: {
      key: bytesToBase64(exportedKey),
      keys: normalizeCloudApiKeys(keys)
    }
  });
}

async function encryptCloudApiKeys(keys, encryptionKey, salt) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: new TextEncoder().encode(KEY_ENCRYPTION_CONTEXT)
    },
    encryptionKey,
    new TextEncoder().encode(JSON.stringify(normalizeCloudApiKeys(keys)))
  );
  return {
    version: KEY_ENCRYPTION_VERSION,
    kdf: {
      name: "PBKDF2",
      hash: "SHA-256",
      iterations: KEY_DERIVATION_ITERATIONS,
      salt: bytesToBase64(salt)
    },
    cipher: {
      name: "AES-GCM",
      iv: bytesToBase64(iv)
    },
    ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
    configured: configuredCloudApiKeys(keys)
  };
}

async function decryptCloudApiKeys(payload, encryptionKey) {
  if (
    payload?.version !== KEY_ENCRYPTION_VERSION ||
    payload?.kdf?.name !== "PBKDF2" ||
    payload?.kdf?.hash !== "SHA-256" ||
    payload?.cipher?.name !== "AES-GCM" ||
    typeof payload?.kdf?.salt !== "string" ||
    typeof payload?.cipher?.iv !== "string" ||
    typeof payload?.ciphertext !== "string"
  ) {
    throw new Error("The saved API-key data is invalid.");
  }
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: base64ToBytes(payload.cipher.iv),
      additionalData: new TextEncoder().encode(KEY_ENCRYPTION_CONTEXT)
    },
    encryptionKey,
    base64ToBytes(payload.ciphertext)
  );
  return normalizeCloudApiKeys(
    JSON.parse(new TextDecoder().decode(plaintext))
  );
}

function validatePassphrase(passphrase) {
  if (passphrase.length < MIN_PASSPHRASE_CHARACTERS) {
    throw new Error("Use a passphrase with at least 8 characters.");
  }
}

async function unlockEncryptedCloudApiKeys(payload, passphrase) {
  validatePassphrase(passphrase);
  const salt = base64ToBytes(payload.kdf.salt);
  const encryptionKey = await deriveCloudEncryptionKey(
    passphrase,
    salt,
    true
  );
  try {
    const keys = await decryptCloudApiKeys(payload, encryptionKey);
    await rememberUnlockedCloudApiKeys(keys, encryptionKey);
    return { keys, encryptionKey, salt };
  } catch {
    throw new Error("Passphrase is incorrect.");
  }
}

async function clearAllCloudApiKeyStorage() {
  await Promise.all([
    chrome.storage.local.remove(CLOUD_KEYS_STORAGE_KEY),
    chrome.storage.local.remove(LEGACY_CLOUD_KEYS_STORAGE_KEY),
    chrome.storage.local.remove(ENCRYPTED_CLOUD_KEYS_STORAGE_KEY),
    chrome.storage.session.remove(LEGACY_CLOUD_KEYS_STORAGE_KEY),
    chrome.storage.session.remove(UNLOCKED_CLOUD_KEYS_STORAGE_KEY)
  ]);
}

async function getCloudApiKeyStatus() {
  const [payload, unlocked, plaintextKeys] = await Promise.all([
    getEncryptedCloudApiKeys(),
    getUnlockedCloudApiKeys(),
    getPlaintextCloudApiKeys()
  ]);
  if (payload) {
    return {
      configured: {
        openai: Boolean(payload.configured?.openai),
        gemini: Boolean(payload.configured?.gemini)
      },
      locked: !unlocked,
      needsMigration: false
    };
  }
  const configured = configuredCloudApiKeys(plaintextKeys);
  const needsMigration = configured.openai || configured.gemini;
  return { configured, locked: needsMigration, needsMigration };
}

async function getCloudApiKeys() {
  return (await getUnlockedCloudApiKeys())?.keys || {
    openai: "",
    gemini: ""
  };
}

async function setCloudApiKeys(input = {}, passphraseInput = "") {
  const passphrase =
    typeof passphraseInput === "string" ? passphraseInput : "";
  const incoming = normalizeCloudApiKeys(input);
  const [payload, existingUnlocked, plaintextKeys] = await Promise.all([
    getEncryptedCloudApiKeys(),
    getUnlockedCloudApiKeys(),
    getPlaintextCloudApiKeys()
  ]);

  let unlocked = existingUnlocked;
  let current = unlocked?.keys || plaintextKeys;
  if (payload && !unlocked) {
    const result = await unlockEncryptedCloudApiKeys(payload, passphrase);
    unlocked = {
      key: bytesToBase64(
        new Uint8Array(await crypto.subtle.exportKey("raw", result.encryptionKey))
      ),
      keys: result.keys
    };
    current = result.keys;
  }

  const next = { ...normalizeCloudApiKeys(current) };
  for (const provider of ["openai", "gemini"]) {
    if (incoming[provider].trim()) next[provider] = incoming[provider].trim();
  }
  const configured = configuredCloudApiKeys(next);
  if (!configured.openai && !configured.gemini) {
    await clearAllCloudApiKeyStorage();
    return { configured, locked: false, needsMigration: false };
  }

  let encryptionKey;
  let salt;
  if (!payload || passphrase) {
    validatePassphrase(passphrase);
    salt = crypto.getRandomValues(new Uint8Array(16));
    encryptionKey = await deriveCloudEncryptionKey(passphrase, salt, true);
  } else {
    if (!unlocked) throw new Error("Unlock Visualese first.");
    salt = base64ToBytes(payload.kdf.salt);
    encryptionKey = await importCloudEncryptionKey(unlocked.key);
  }

  const encrypted = await encryptCloudApiKeys(next, encryptionKey, salt);
  await Promise.all([
    chrome.storage.local.set({
      [ENCRYPTED_CLOUD_KEYS_STORAGE_KEY]: encrypted
    }),
    rememberUnlockedCloudApiKeys(next, encryptionKey),
    chrome.storage.local.remove(CLOUD_KEYS_STORAGE_KEY),
    chrome.storage.local.remove(LEGACY_CLOUD_KEYS_STORAGE_KEY),
    chrome.storage.session.remove(LEGACY_CLOUD_KEYS_STORAGE_KEY)
  ]);
  return { configured, locked: false, needsMigration: false };
}

async function unlockCloudApiKeys(passphraseInput = "") {
  const passphrase =
    typeof passphraseInput === "string" ? passphraseInput : "";
  const payload = await getEncryptedCloudApiKeys();
  if (!payload) {
    const plaintextKeys = await getPlaintextCloudApiKeys();
    if (!Object.values(configuredCloudApiKeys(plaintextKeys)).some(Boolean)) {
      throw new Error("No saved API key was found.");
    }
    return setCloudApiKeys({}, passphrase);
  }
  const { keys } = await unlockEncryptedCloudApiKeys(payload, passphrase);
  return {
    configured: configuredCloudApiKeys(keys),
    locked: false,
    needsMigration: false
  };
}

async function clearCloudApiKey(provider) {
  const [payload, unlocked] = await Promise.all([
    getEncryptedCloudApiKeys(),
    getUnlockedCloudApiKeys()
  ]);
  if (!payload || !unlocked) throw new Error("Unlock Visualese first.");

  const next = normalizeCloudApiKeys(unlocked.keys);
  next[provider] = "";
  const configured = configuredCloudApiKeys(next);
  if (!configured.openai && !configured.gemini) {
    await clearAllCloudApiKeyStorage();
    return { configured, locked: false, needsMigration: false };
  }

  const encryptionKey = await importCloudEncryptionKey(unlocked.key);
  const encrypted = await encryptCloudApiKeys(
    next,
    encryptionKey,
    base64ToBytes(payload.kdf.salt)
  );
  await Promise.all([
    chrome.storage.local.set({
      [ENCRYPTED_CLOUD_KEYS_STORAGE_KEY]: encrypted
    }),
    chrome.storage.session.set({
      [UNLOCKED_CLOUD_KEYS_STORAGE_KEY]: {
        key: unlocked.key,
        keys: next
      }
    })
  ]);
  return { configured, locked: false, needsMigration: false };
}

if (chrome.storage?.local?.setAccessLevel) {
  void chrome.storage.local.setAccessLevel({
    accessLevel: "TRUSTED_CONTEXTS"
  });
}
if (chrome.storage?.session?.setAccessLevel) {
  void chrome.storage.session.setAccessLevel({
    accessLevel: "TRUSTED_CONTEXTS"
  });
}

async function getCustomPrompt() {
  const stored = await chrome.storage.local.get([
    CUSTOM_PROMPT_STORAGE_KEY,
    CUSTOM_PROMPT_RESTORATION_KEY
  ]);
  const value = stored?.[CUSTOM_PROMPT_STORAGE_KEY];
  if (stored?.[CUSTOM_PROMPT_RESTORATION_KEY] === true) {
    return typeof value === "string" ? value : DEFAULT_CUSTOM_PROMPT;
  }

  const restoredValue =
    typeof value === "string" && value.trim() ? value : DEFAULT_CUSTOM_PROMPT;
  await chrome.storage.local.set({
    [CUSTOM_PROMPT_STORAGE_KEY]: restoredValue,
    [CUSTOM_PROMPT_RESTORATION_KEY]: true
  });
  return restoredValue;
}

async function setCustomPrompt(input) {
  const value =
    typeof input === "string"
      ? input.trim().slice(0, MAX_CUSTOM_PROMPT_CHARACTERS)
      : "";
  await chrome.storage.local.set({
    [CUSTOM_PROMPT_STORAGE_KEY]: value,
    [CUSTOM_PROMPT_RESTORATION_KEY]: true
  });
  return value;
}

function normalizeModelOutputs(input = {}) {
  const enabled = MODEL_IDS.filter((model) => input?.[model] === true);
  const selected = enabled.length === 1 ? enabled[0] : enabled[0] || "openai";
  return Object.fromEntries(
    MODEL_IDS.map((model) => [model, model === selected])
  );
}

async function getModelOutputs() {
  const stored = await chrome.storage.local.get(MODEL_OUTPUTS_STORAGE_KEY);
  const value = stored?.[MODEL_OUTPUTS_STORAGE_KEY];
  const next = normalizeModelOutputs(value);
  if (JSON.stringify(value) !== JSON.stringify(next)) {
    await chrome.storage.local.set({
      [MODEL_OUTPUTS_STORAGE_KEY]: next
    });
  }
  return next;
}

async function setModelOutputs(input = {}) {
  const next = normalizeModelOutputs(input);
  await chrome.storage.local.set({
    [MODEL_OUTPUTS_STORAGE_KEY]: next
  });
  return next;
}

function blobToDataUrl(blob) {
  return blob.arrayBuffer().then((buffer) => {
    const bytes = new Uint8Array(buffer);
    const chunks = [];
    const chunkSize = 32_768;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      chunks.push(
        String.fromCharCode(
          ...bytes.subarray(offset, offset + chunkSize)
        )
      );
    }
    return `data:${blob.type || "image/jpeg"};base64,${btoa(
      chunks.join("")
    )}`;
  });
}

async function ensureImageOriginPermission(imageUrl, pageOrigin) {
  const url = new URL(imageUrl);
  if (!["http:", "https:"].includes(url.protocol)) {
    return;
  }
  if (url.origin === pageOrigin) {
    return;
  }

  const originPattern = `${url.origin}/*`;
  const granted = await chrome.permissions.request({
    origins: [originPattern]
  });
  if (!granted) {
    throw new DOMException(
      `Permission to read the full-size image from ${url.host} was not granted.`,
      "NotAllowedError"
    );
  }
}

async function scaleFullImageBlob(sourceBlob) {
  const bitmap = await createImageBitmap(sourceBlob);
  try {
    const scale = Math.min(
      1,
      MAX_ANALYSIS_EDGE / Math.max(bitmap.width, bitmap.height)
    );
    const outputWidth = Math.max(1, Math.round(bitmap.width * scale));
    const outputHeight = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(outputWidth, outputHeight);
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) {
      throw new DOMException(
        "Chrome could not scale the full-size image.",
        "NotReadableError"
      );
    }
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, outputWidth, outputHeight);
    context.drawImage(bitmap, 0, 0, outputWidth, outputHeight);
    const outputBlob = await canvas.convertToBlob({
      type: "image/jpeg",
      quality: 0.84
    });
    return {
      dataUrl: await blobToDataUrl(outputBlob),
      diagnostics: {
        sourceWidth: bitmap.width,
        sourceHeight: bitmap.height,
        outputWidth,
        outputHeight,
        sourceBytes: sourceBlob.size,
        outputBytes: outputBlob.size
      }
    };
  } finally {
    bitmap.close();
  }
}

async function prepareFullImage(message, sender) {
  if (
    typeof message.imageUrl !== "string" ||
    !message.imageUrl ||
    !/^(https?:|data:)/.test(message.imageUrl)
  ) {
    throw new TypeError(
      "This image does not expose a fetchable full-size source."
    );
  }

  const startedAt = performance.now();
  logBackground("image.full-source.start", {
    tabId: sender.tab?.id ?? null,
    protocol: new URL(message.imageUrl).protocol
  });
  await ensureImageOriginPermission(message.imageUrl, message.pageOrigin);
  const response = await fetch(message.imageUrl, {
    credentials: "omit",
    cache: "force-cache"
  });
  if (!response.ok) {
    throw new Error(`The image source returned HTTP ${response.status}.`);
  }

  const declaredBytes = Number(response.headers.get("content-length")) || 0;
  if (declaredBytes > MAX_SOURCE_IMAGE_BYTES) {
    throw new Error("The full-size image exceeds Visualese's 25 MB limit.");
  }
  const sourceBlob = await response.blob();
  if (
    !sourceBlob.type.startsWith("image/") ||
    sourceBlob.size > MAX_SOURCE_IMAGE_BYTES
  ) {
    throw new Error(
      sourceBlob.size > MAX_SOURCE_IMAGE_BYTES
        ? "The full-size image exceeds Visualese's 25 MB limit."
        : "The selected source did not return an image."
    );
  }

  const result = await scaleFullImageBlob(sourceBlob);
  result.diagnostics.elapsedMs = Math.round(
    performance.now() - startedAt
  );
  logBackground("image.full-source.complete", {
    tabId: sender.tab?.id ?? null,
    ...result.diagnostics
  });
  return { ok: true, ...result };
}

async function prepareVisibleVisualFrame(message, sender) {
  const isGifFrame =
    message.type === "EYEWORD_PREPARE_PAUSED_GIF_FRAME";
  const logPrefix = isGifFrame ? "gif.paused-frame" : "video.paused-frame";
  const visualLabel = isGifFrame ? "GIF" : "video";
  const rect = message.rect;
  const viewportWidth = Number(message.viewportWidth);
  const viewportHeight = Number(message.viewportHeight);
  if (
    !sender.tab ||
    !rect ||
    ![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite) ||
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(viewportHeight) ||
    rect.width <= 0 ||
    rect.height <= 0 ||
    viewportWidth <= 0 ||
    viewportHeight <= 0
  ) {
    throw new TypeError(`The paused ${visualLabel} frame bounds are invalid.`);
  }

  const startedAt = performance.now();
  logBackground(`${logPrefix}.start`, {
    tabId: sender.tab.id ?? null,
    windowId: sender.tab.windowId ?? null,
    rect
  });
  const screenshotDataUrl = await chrome.tabs.captureVisibleTab(
    sender.tab.windowId,
    { format: "png" }
  );
  const screenshotBlob = await (await fetch(screenshotDataUrl)).blob();
  const bitmap = await createImageBitmap(screenshotBlob);
  try {
    const scaleX = bitmap.width / viewportWidth;
    const scaleY = bitmap.height / viewportHeight;
    const clippedLeft = Math.max(0, rect.left);
    const clippedTop = Math.max(0, rect.top);
    const clippedRight = Math.min(viewportWidth, rect.left + rect.width);
    const clippedBottom = Math.min(viewportHeight, rect.top + rect.height);
    if (
      clippedRight - clippedLeft < 1 ||
      clippedBottom - clippedTop < 1
    ) {
      throw new DOMException(
        `The paused ${visualLabel} frame is outside the visible viewport.`,
        "NotReadableError"
      );
    }

    const sourceX = Math.max(0, Math.round(clippedLeft * scaleX));
    const sourceY = Math.max(0, Math.round(clippedTop * scaleY));
    const sourceWidth = Math.min(
      bitmap.width - sourceX,
      Math.max(1, Math.round((clippedRight - clippedLeft) * scaleX))
    );
    const sourceHeight = Math.min(
      bitmap.height - sourceY,
      Math.max(1, Math.round((clippedBottom - clippedTop) * scaleY))
    );
    const outputScale = Math.min(
      1,
      MAX_ANALYSIS_EDGE / Math.max(sourceWidth, sourceHeight)
    );
    const outputWidth = Math.max(1, Math.round(sourceWidth * outputScale));
    const outputHeight = Math.max(1, Math.round(sourceHeight * outputScale));
    const canvas = new OffscreenCanvas(outputWidth, outputHeight);
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) {
      throw new DOMException(
        `Chrome could not crop the paused ${visualLabel} frame.`,
        "NotReadableError"
      );
    }
    context.drawImage(
      bitmap,
      sourceX,
      sourceY,
      sourceWidth,
      sourceHeight,
      0,
      0,
      outputWidth,
      outputHeight
    );
    const outputBlob = await canvas.convertToBlob({
      type: "image/jpeg",
      quality: 0.84
    });
    const diagnostics = {
      sourceWidth,
      sourceHeight,
      outputWidth,
      outputHeight,
      outputBytes: outputBlob.size,
      elapsedMs: Math.round(performance.now() - startedAt)
    };
    logBackground(`${logPrefix}.complete`, {
      tabId: sender.tab.id ?? null,
      ...diagnostics
    });
    return {
      ok: true,
      dataUrl: await blobToDataUrl(outputBlob),
      diagnostics
    };
  } finally {
    bitmap.close();
  }
}

function providerErrorMessage(provider, status, payload) {
  const providerName =
    provider === "openai" ? "GPT-5.6 Sol" : "Gemini 3.6 Flash";
  const apiMessage =
    payload?.error?.message ||
    payload?.message ||
    (typeof payload === "string" ? payload : "");
  const suffix = apiMessage ? ` ${apiMessage}` : "";
  return `${providerName} returned HTTP ${status}.${suffix}`.trim();
}

async function readJsonResponse(response) {
  const text = await response.text();
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 240) };
  }
}

function extractOpenAIText(payload) {
  if (typeof payload?.output_text === "string") {
    return payload.output_text;
  }

  return (payload?.output || [])
    .flatMap((item) => item?.content || [])
    .filter((part) => part?.type === "output_text" && part?.text)
    .map((part) => part.text)
    .join("");
}

function extractGeminiText(payload) {
  return (payload?.candidates || [])
    .flatMap((candidate) => candidate?.content?.parts || [])
    .filter((part) => !part?.thought && typeof part?.text === "string")
    .map((part) => part.text)
    .join("");
}

function parseDescriptorResult(text, provider) {
  if (!text) {
    throw new Error(
      `${provider === "openai" ? "GPT-5.6 Sol" : "Gemini 3.6 Flash"} returned no text.`
    );
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      `${provider === "openai" ? "GPT-5.6 Sol" : "Gemini 3.6 Flash"} returned invalid structured output.`
    );
  }
}

async function analyzeWithOpenAI(message, signal) {
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${message.apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: "gpt-5.6-sol",
      store: false,
      reasoning: { effort: "none" },
      input: [
        ...(message.systemPrompt
          ? [
              {
                role: "developer",
                content: [
                  { type: "input_text", text: message.systemPrompt }
                ]
              }
            ]
          : []),
        {
          role: "user",
          content: [
            { type: "input_text", text: message.userPrompt },
            {
              type: "input_image",
              image_url: message.imageDataUrl,
              detail: "low"
            }
          ]
        }
      ],
      text: {
        verbosity: "low",
        format: {
          type: "json_schema",
          name: "eyeword_visual_descriptors",
          strict: true,
          schema: message.responseSchema
        }
      },
      max_output_tokens: 700
    }),
    signal
  });
  const payload = await readJsonResponse(response);
  if (!response.ok) {
    throw new Error(providerErrorMessage("openai", response.status, payload));
  }
  return parseDescriptorResult(extractOpenAIText(payload), "openai");
}

async function analyzeWithGemini(message, signal) {
  const base64Image = message.imageDataUrl.replace(
    /^data:image\/[a-zA-Z0-9.+-]+;base64,/,
    ""
  );
  const response = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": message.apiKey
      },
      body: JSON.stringify({
        ...(message.systemPrompt
          ? {
              system_instruction: {
                parts: [{ text: message.systemPrompt }]
              }
            }
          : {}),
        contents: [
          {
            role: "user",
            parts: [
              { text: message.userPrompt },
              {
                inline_data: {
                  mime_type: "image/jpeg",
                  data: base64Image
                }
              }
            ]
          }
        ],
        generationConfig: {
          thinkingConfig: { thinkingLevel: "minimal" },
          responseFormat: {
            text: {
              mimeType: "APPLICATION_JSON",
              schema: message.responseSchema
            }
          },
          maxOutputTokens: 700
        }
      }),
      signal
    }
  );
  const payload = await readJsonResponse(response);
  if (!response.ok) {
    throw new Error(providerErrorMessage("gemini", response.status, payload));
  }
  return parseDescriptorResult(extractGeminiText(payload), "gemini");
}

async function analyzeWithCloudProvider(message, sender) {
  const provider = message.provider;
  if (!["openai", "gemini"].includes(provider)) {
    throw new TypeError("Unknown Visualese cloud provider.");
  }
  const apiKey = (await getCloudApiKeys())[provider];
  if (
    !apiKey ||
    typeof message.imageDataUrl !== "string" ||
    !message.imageDataUrl.startsWith("data:image/jpeg;base64,")
  ) {
    throw new TypeError(
      !apiKey
        ? `Add a ${provider === "openai" ? "GPT-5.6 Sol" : "Gemini 3.6 Flash"} API key first.`
        : "The cloud-analysis request is incomplete."
    );
  }
  const providerMessage = { ...message, apiKey };

  const requestKey = `${sender.tab?.id ?? "unknown"}:${provider}`;
  cloudRequestControllers.get(requestKey)?.abort();
  const controller = new AbortController();
  cloudRequestControllers.set(requestKey, controller);
  const timeout = setTimeout(
    () => controller.abort(new DOMException("Cloud request timed out.", "TimeoutError")),
    CLOUD_REQUEST_TIMEOUT_MS
  );
  const startedAt = performance.now();
  logBackground("provider.request.start", {
    provider,
    model: provider === "openai" ? "gpt-5.6-sol" : "gemini-3.6-flash",
    mode: provider === "openai" ? "reasoning:none" : "thinking:minimal",
    requestId: message.requestId ?? null,
    tabId: sender.tab?.id ?? null
  });

  try {
    const descriptors =
      provider === "openai"
        ? await analyzeWithOpenAI(providerMessage, controller.signal)
        : await analyzeWithGemini(providerMessage, controller.signal);
    const elapsedMs = Math.round(performance.now() - startedAt);
    logBackground("provider.request.complete", {
      provider,
      requestId: message.requestId ?? null,
      elapsedMs,
      tabId: sender.tab?.id ?? null
    });
    return { ok: true, descriptors, diagnostics: { elapsedMs } };
  } catch (error) {
    const elapsedMs = Math.round(performance.now() - startedAt);
    const normalizedError =
      error?.name === "AbortError"
        ? "The model request was cancelled or timed out."
        : error?.message || String(error);
    logBackground("provider.request.failed", {
      provider,
      requestId: message.requestId ?? null,
      elapsedMs,
      name: error?.name || "Error",
      message: normalizedError,
      tabId: sender.tab?.id ?? null
    });
    return {
      ok: false,
      error: normalizedError,
      diagnostics: { elapsedMs }
    };
  } finally {
    clearTimeout(timeout);
    if (cloudRequestControllers.get(requestKey) === controller) {
      cloudRequestControllers.delete(requestKey);
    }
  }
}

async function showRestrictedPageError(tabId) {
  await Promise.all([
    chrome.action.setBadgeBackgroundColor({ tabId, color: "#111111" }),
    chrome.action.setBadgeText({ tabId, text: "!" }),
    chrome.action.setTitle({
      tabId,
      title: "Visualese cannot run on this browser page"
    })
  ]);
}

async function clearActionError(tabId) {
  await Promise.all([
    chrome.action.setBadgeText({ tabId, text: "" }),
    chrome.action.setTitle({ tabId, title: "Toggle Visualese" })
  ]);
}

chrome.action.onClicked.addListener(async (tab) => {
  logBackground("toolbar.clicked", {
    tabId: tab.id ?? null,
    protocol: (() => {
      try {
        return new URL(tab.url || "").protocol;
      } catch {
        return "unknown";
      }
    })()
  });
  if (!tab.id) {
    logBackground("toolbar.missing-tab-id");
    return;
  }

  if (isRestrictedPage(tab.url)) {
    logBackground("injection.blocked-restricted-page", { tabId: tab.id });
    await showRestrictedPageError(tab.id);
    return;
  }

  try {
    await clearActionError(tab.id);
    logBackground("injection.start", { tabId: tab.id });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["content.js"]
    });
    logBackground("injection.complete", { tabId: tab.id });
  } catch (error) {
    logBackground("injection.failed", {
      tabId: tab.id,
      name: error?.name || "Error",
      message: error?.message || String(error)
    });
    await showRestrictedPageError(tab.id);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (
    ![
      "EYEWORD_PREPARE_FULL_IMAGE",
      "EYEWORD_PREPARE_PAUSED_VIDEO_FRAME",
      "EYEWORD_PREPARE_PAUSED_GIF_FRAME"
    ].includes(message?.type)
  ) {
    return false;
  }

  const isVisibleFrameRequest = [
    "EYEWORD_PREPARE_PAUSED_VIDEO_FRAME",
    "EYEWORD_PREPARE_PAUSED_GIF_FRAME"
  ].includes(message.type);
  const preparation = isVisibleFrameRequest
    ? prepareVisibleVisualFrame(message, sender)
    : prepareFullImage(message, sender);
  preparation
    .then(sendResponse)
    .catch((error) => {
      logBackground(
        message.type === "EYEWORD_PREPARE_PAUSED_VIDEO_FRAME"
          ? "video.paused-frame.failed"
          : message.type === "EYEWORD_PREPARE_PAUSED_GIF_FRAME"
          ? "gif.paused-frame.failed"
          : "image.full-source.failed",
        {
        tabId: sender.tab?.id ?? null,
        name: error?.name || "Error",
        message: error?.message || String(error)
        }
      );
      sendResponse({
        ok: false,
        error: error?.message || String(error),
        errorName: error?.name || "Error"
      });
    });
  return true;
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "EYEWORD_GET_RUNTIME_INFO") {
    sendResponse({
      ok: true,
      version: BUILD_VERSION,
      storageLocalAvailable: Boolean(chrome.storage?.local)
    });
    return false;
  }

  if (message?.type === "EYEWORD_GET_API_KEY_STATUS") {
    Promise.all([getCloudApiKeyStatus(), getCustomPrompt(), getModelOutputs()])
      .then(([keyStatus, customPrompt, modelOutputs]) =>
        sendResponse({
          ok: true,
          ...keyStatus,
          customPrompt,
          modelOutputs
        })
      )
      .catch((error) =>
        sendResponse({ ok: false, error: error?.message || String(error) })
      );
    return true;
  }

  if (message?.type === "EYEWORD_SET_API_KEYS") {
    Promise.all([
      setCloudApiKeys(message.keys, message.passphrase),
      setCustomPrompt(message.customPrompt),
      setModelOutputs(message.modelOutputs)
    ])
      .then(([keyStatus, customPrompt, modelOutputs]) =>
        sendResponse({
          ok: true,
          ...keyStatus,
          customPrompt,
          modelOutputs
        })
      )
      .catch((error) =>
        sendResponse({ ok: false, error: error?.message || String(error) })
      );
    return true;
  }

  if (message?.type === "EYEWORD_UNLOCK_API_KEYS") {
    unlockCloudApiKeys(message.passphrase)
      .then((keyStatus) => sendResponse({ ok: true, ...keyStatus }))
      .catch((error) =>
        sendResponse({ ok: false, error: error?.message || String(error) })
      );
    return true;
  }

  if (message?.type === "EYEWORD_FORGET_API_KEYS") {
    clearAllCloudApiKeyStorage()
      .then(() =>
        sendResponse({
          ok: true,
          configured: { openai: false, gemini: false },
          locked: false,
          needsMigration: false
        })
      )
      .catch((error) =>
        sendResponse({ ok: false, error: error?.message || String(error) })
      );
    return true;
  }

  if (message?.type === "EYEWORD_SET_MODEL_OUTPUTS") {
    setModelOutputs(message.modelOutputs)
      .then((modelOutputs) =>
        sendResponse({ ok: true, modelOutputs })
      )
      .catch((error) =>
        sendResponse({ ok: false, error: error?.message || String(error) })
      );
    return true;
  }

  if (message?.type === "EYEWORD_CLEAR_API_KEY") {
    if (!["openai", "gemini"].includes(message.provider)) {
      sendResponse({ ok: false, error: "Unknown Visualese cloud provider." });
      return false;
    }
    clearCloudApiKey(message.provider)
      .then((keyStatus) => sendResponse({ ok: true, ...keyStatus }))
      .catch((error) =>
        sendResponse({ ok: false, error: error?.message || String(error) })
      );
    return true;
  }

  return false;
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "EYEWORD_ANALYZE_CLOUD") {
    return false;
  }

  analyzeWithCloudProvider(message, sender)
    .then(sendResponse)
    .catch((error) => {
      sendResponse({
        ok: false,
        error: error?.message || String(error)
      });
    });
  return true;
});

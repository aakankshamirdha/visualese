import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { webcrypto } from "node:crypto";

const testsDir = dirname(fileURLToPath(import.meta.url));
const extensionDir = resolve(testsDir, "..");
const chromeBinary =
  process.env.CHROME_BIN ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const testResults = [];
const allModelOutputs = {
  openai: true,
  gemini: false
};
const restoredCustomPrompt = `
Describe the image in 4 to 5 terms using technical language used by graphic designers, architects, cinematographers etc. Or mention the real life material used in the graphic like pen type (ink, gel, ball point etc) or paper type (vellum, textured etc). Each term should be 2-3 words. No longer than that. Don't be scared to use technical terminology. The goal here is to tell users about the specifics of the image they have selected and introduce them to technical ways of describing that image precisely.

Additionally make sure if you're using terms to describe colors and shades, you use specific terms like wheat or cobalt depending on the shade instead of broad color terms like brown or blue.
`.trim();

async function test(name, run) {
  try {
    await run();
    testResults.push({ name, ok: true });
    console.log(`✓ ${name}`);
  } catch (error) {
    testResults.push({ name, ok: false, error });
    console.error(`✗ ${name}`);
    console.error(error?.stack || error);
  }
}

function assertIncludes(source, value, label = value) {
  assert.ok(source.includes(value), `Missing ${label}`);
}

async function createBackgroundMessageHarness(options = {}) {
  const source = await readFile(
    join(extensionDir, "background.js"),
    "utf8"
  );
  const messageListeners = [];
  const localValues = options.localValues || {};
  const sessionValues = options.sessionValues || {};
  const storageArea = (values) => ({
    async get(key) {
      if (Array.isArray(key)) {
        return Object.fromEntries(key.map((item) => [item, values[item]]));
      }
      return { [key]: values[key] };
    },
    async set(nextValues) {
      Object.assign(values, nextValues);
    },
    async remove(key) {
      delete values[key];
    }
  });
  const chrome = {
    action: {
      onClicked: { addListener() {} },
      async setBadgeBackgroundColor() {},
      async setBadgeText() {},
      async setTitle() {}
    },
    permissions: {
      async request() {
        return true;
      }
    },
    runtime: {
      onMessage: {
        addListener(listener) {
          messageListeners.push(listener);
        }
      }
    },
    scripting: {
      async executeScript() {}
    },
    storage: {
      local: storageArea(localValues),
      session: storageArea(sessionValues)
    }
  };

  runInNewContext(source, {
    AbortController,
    DOMException,
    URL,
    Uint8Array,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    chrome,
    crypto: webcrypto,
    console: { info() {} },
    fetch: options.fetch || fetch,
    performance,
    setTimeout,
    clearTimeout
  });

  return {
    localValues,
    sessionValues,
    sendMessage(message) {
      return new Promise((resolveMessage, rejectMessage) => {
        let asyncResponseExpected = false;
        let settled = false;
        const sendResponse = (response) => {
          if (!settled) {
            settled = true;
            resolveMessage(
              response === undefined
                ? undefined
                : JSON.parse(JSON.stringify(response))
            );
          }
        };
        try {
          for (const listener of messageListeners) {
            if (listener(message, {}, sendResponse) === true) {
              asyncResponseExpected = true;
            }
          }
        } catch (error) {
          rejectMessage(error);
          return;
        }
        if (!asyncResponseExpected && !settled) {
          resolveMessage(undefined);
        }
      });
    }
  };
}

function mimeType(pathname) {
  return (
    {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".json": "application/json; charset=utf-8",
      ".md": "text/markdown; charset=utf-8",
      ".woff2": "font/woff2"
    }[extname(pathname)] || "application/octet-stream"
  );
}

async function startFixtureServer() {
  const server = createServer(async (request, response) => {
    try {
      const requestUrl = new URL(request.url, "http://127.0.0.1");
      const relativePath =
        requestUrl.pathname === "/"
          ? "tests/fixture.html"
          : requestUrl.pathname.replace(/^\/+/, "");
      const resolvedPath = resolve(extensionDir, normalize(relativePath));

      if (
        !resolvedPath.startsWith(`${extensionDir}/`) ||
        !(await stat(resolvedPath)).isFile()
      ) {
        response.writeHead(404).end("Not found");
        return;
      }

      response.writeHead(200, {
        "Content-Type": mimeType(resolvedPath),
        "Cache-Control": "no-store"
      });
      response.end(await readFile(resolvedPath));
    } catch {
      response.writeHead(404).end("Not found");
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });

  const address = server.address();
  return {
    server,
    origin: `http://127.0.0.1:${address.port}`
  };
}

async function waitFor(check, options = {}) {
  const timeoutMs = options.timeoutMs || 8_000;
  const intervalMs = options.intervalMs || 40;
  const startedAt = Date.now();
  let lastError;

  while (Date.now() - startedAt < timeoutMs) {
    try {
      const value = await check();
      if (value) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs));
  }

  throw lastError || new Error(`Timed out after ${timeoutMs} ms`);
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}: ${url}`);
  }
  return response.json();
}

class CdpClient {
  constructor(webSocketUrl) {
    this.webSocketUrl = webSocketUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    this.socket = new WebSocket(this.webSocketUrl);
    this.socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);

      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) {
          return;
        }
        this.pending.delete(message.id);
        if (message.error) {
          pending.reject(new Error(message.error.message));
        } else {
          pending.resolve(message.result);
        }
        return;
      }

      const handlers = this.listeners.get(message.method) || [];
      for (const handler of handlers) {
        handler(message.params);
      }
    });

    await new Promise((resolveOpen, rejectOpen) => {
      this.socket.addEventListener("open", resolveOpen, { once: true });
      this.socket.addEventListener("error", rejectOpen, { once: true });
    });
  }

  on(method, handler) {
    const handlers = this.listeners.get(method) || [];
    handlers.push(handler);
    this.listeners.set(method, handlers);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolveSend, rejectSend) => {
      this.pending.set(id, { resolve: resolveSend, reject: rejectSend });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const response = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true
    });

    if (response.exceptionDetails) {
      throw new Error(
        response.exceptionDetails.exception?.description ||
          response.exceptionDetails.text
      );
    }

    return response.result.value;
  }

  close() {
    this.socket.close();
  }
}

async function startBrowser(origin) {
  if (!existsSync(chromeBinary)) {
    throw new Error(
      `Chrome was not found at ${chromeBinary}. Set CHROME_BIN to its executable.`
    );
  }

  const profileDir = await mkdtemp(join(tmpdir(), "eyeword-tests-"));
  const chrome = spawn(
    chromeBinary,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
      `${origin}/tests/fixture.html?scenario=success`
    ],
    {
      stdio: ["ignore", "pipe", "pipe"]
    }
  );

  let stderr = "";
  chrome.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  const devToolsPortFile = join(profileDir, "DevToolsActivePort");
  const port = await waitFor(async () => {
    if (!existsSync(devToolsPortFile)) {
      return null;
    }
    const [value] = (await readFile(devToolsPortFile, "utf8")).trim().split("\n");
    return Number(value) || null;
  });

  const targets = await waitFor(async () => {
    const list = await fetchJson(`http://127.0.0.1:${port}/json/list`);
    return list.length ? list : null;
  });
  const pageTarget = targets.find(
    (target) =>
      target.type === "page" && target.url.includes("/tests/fixture.html")
  );

  if (!pageTarget) {
    throw new Error("Chrome did not open the Eyeword fixture page.");
  }

  const client = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await client.connect();
  await client.send("Page.enable");
  await client.send("Runtime.enable");

  return {
    chrome,
    client,
    origin,
    profileDir,
    stderr,
    async stop() {
      client.close();
      chrome.kill("SIGTERM");
      await new Promise((resolveExit) => {
        if (chrome.exitCode !== null) {
          resolveExit();
          return;
        }
        chrome.once("exit", resolveExit);
        setTimeout(resolveExit, 2_000);
      });
      await rm(profileDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100
      });
    }
  };
}

async function navigate(browserRun, scenario) {
  const url = `${browserRun.origin}/tests/fixture.html?scenario=${scenario}`;
  await browserRun.client.send("Page.navigate", { url });
  await waitFor(() =>
    browserRun.client.evaluate(
      `document.readyState === "complete" &&
       Boolean(globalThis.__eyewordSessionVisualDescriber)`
    )
  );
}

async function dispatch(client, imageId, type) {
  await client.evaluate(`
    (() => {
      const image = document.getElementById(${JSON.stringify(imageId)});
      const rect = image.getBoundingClientRect();
      image.dispatchEvent(new ${
        type === "pointermove" ? "PointerEvent" : "MouseEvent"
      }(${JSON.stringify(type)}, {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2
      }));
      return true;
    })()
  `);
}

async function shadowState(client) {
  return client.evaluate(`
    (() => {
      const host = document.getElementById("eyeword-session-root");
      const root = host?.shadowRoot;
      const settingsView = root?.querySelector(".settings-view");
      const diagnostics =
        globalThis.__eyewordSessionVisualDescriber?.getDiagnostics?.() || null;
      return {
        hostDisplay: host?.style.display || "",
        hostVisibility: host?.style.visibility || "",
        outlineDisplay: root?.querySelector(".hover-outline")?.style.display || "",
        hoverLabel: root?.querySelector(".hover-label")?.textContent?.trim() || "",
        hoverLabelDisplay:
          root?.querySelector(".hover-label")?.style.display || "",
        hoverLabelColor:
          root?.querySelector(".hover-label")
            ? getComputedStyle(root.querySelector(".hover-label")).color
            : "",
        hoverLabelTextTransform:
          root?.querySelector(".hover-label")
            ? getComputedStyle(root.querySelector(".hover-label")).textTransform
            : "",
        hoverLabelFontFamily:
          root?.querySelector(".hover-label")
            ? getComputedStyle(root.querySelector(".hover-label")).fontFamily
            : "",
        hoverLabelFontSize:
          root?.querySelector(".hover-label")
            ? getComputedStyle(root.querySelector(".hover-label")).fontSize
            : "",
        hoverLabelLeft:
          root?.querySelector(".hover-label")?.getBoundingClientRect().left || 0,
        hoverLabelBottom:
          root?.querySelector(".hover-label")?.getBoundingClientRect().bottom || 0,
        outlineLeft:
          root?.querySelector(".hover-outline")?.getBoundingClientRect().left || 0,
        outlineTop:
          root?.querySelector(".hover-outline")?.getBoundingClientRect().top || 0,
        outlineWidth:
          root?.querySelector(".hover-outline")?.getBoundingClientRect().width || 0,
        outlineHeight:
          root?.querySelector(".hover-outline")?.getBoundingClientRect().height || 0,
        selectedOutlineDisplay:
          root?.querySelector(".selected-outline")?.style.display || "",
        selectedOutlineLeft:
          root?.querySelector(".selected-outline")
            ?.getBoundingClientRect().left || 0,
        selectedOutlineTop:
          root?.querySelector(".selected-outline")
            ?.getBoundingClientRect().top || 0,
        selectedOutlineWidth:
          root?.querySelector(".selected-outline")
            ?.getBoundingClientRect().width || 0,
        selectedOutlineHeight:
          root?.querySelector(".selected-outline")
            ?.getBoundingClientRect().height || 0,
        gifFreezeDisplay:
          root?.querySelector(".gif-freeze")?.style.display || "",
        panelDisplay: root?.querySelector(".panel")?.style.display || "",
        panelVisibility: root?.querySelector(".panel")?.style.visibility || "",
        panelLeft:
          root?.querySelector(".panel")?.getBoundingClientRect().left || 0,
        panelTop:
          root?.querySelector(".panel")?.getBoundingClientRect().top || 0,
        imageARight:
          document.getElementById("image-a")?.getBoundingClientRect().right || 0,
        imageALeft:
          document.getElementById("image-a")?.getBoundingClientRect().left || 0,
        imageATop:
          document.getElementById("image-a")?.getBoundingClientRect().top || 0,
        imageAWidth:
          document.getElementById("image-a")?.getBoundingClientRect().width || 0,
        imageAHeight:
          document.getElementById("image-a")?.getBoundingClientRect().height || 0,
        pausedVideoLeft:
          document.getElementById("video-paused")?.getBoundingClientRect().left || 0,
        pausedVideoTop:
          document.getElementById("video-paused")?.getBoundingClientRect().top || 0,
        pausedVideoWidth:
          document.getElementById("video-paused")?.getBoundingClientRect().width || 0,
        pausedVideoHeight:
          document.getElementById("video-paused")?.getBoundingClientRect().height || 0,
        panelDragging:
          root?.querySelector(".panel")?.dataset.dragging || "",
        panelHeaderCursor:
          root?.querySelector(".panel-header")
            ? getComputedStyle(root.querySelector(".panel-header")).cursor
            : "",
        panelHeaderHeight:
          root?.querySelector(".panel-header")?.getBoundingClientRect().height ||
          0,
        headerActionsGap:
          root?.querySelector(".header-actions")
            ? getComputedStyle(root.querySelector(".header-actions")).gap
            : "",
        headerButtonGap:
          root?.querySelector(".settings-toggle") &&
          root?.querySelector(".close")
            ? root.querySelector(".close").getBoundingClientRect().left -
              root.querySelector(".settings-toggle").getBoundingClientRect()
                .right
            : 0,
        headerActionTopInset:
          root?.querySelector(".panel") && root?.querySelector(".close")
            ? root.querySelector(".close").getBoundingClientRect().top -
              root.querySelector(".panel").getBoundingClientRect().top
            : 0,
        headerActionRightInset:
          root?.querySelector(".panel") && root?.querySelector(".close")
            ? root.querySelector(".panel").getBoundingClientRect().right -
              root.querySelector(".close").getBoundingClientRect().right
            : 0,
        panelClientWidth: root?.querySelector(".panel")?.clientWidth || 0,
        panelRectWidth:
          root?.querySelector(".panel")?.getBoundingClientRect().width || 0,
        panelScrollWidth: root?.querySelector(".panel")?.scrollWidth || 0,
        panelOverflowX:
          root?.querySelector(".panel")
            ? getComputedStyle(root.querySelector(".panel")).overflowX
            : "",
        settingsExpanded:
          root?.querySelector(".settings-toggle")?.getAttribute(
            "aria-expanded"
          ) || "",
        settingsLabel:
          root?.querySelector(".settings-toggle")?.getAttribute("aria-label") ||
          "",
        settingsViewOpen:
          root?.querySelector(".settings-view")?.dataset.open || "",
        settingsViewText:
          root
            ?.querySelector(".settings-view")
            ?.textContent?.replace(/\\s+/g, " ")
            .trim() || "",
        settingsHeadingTexts: [
          ...(settingsView?.querySelectorAll(
            ".model-output-title, .key-label, .passphrase-label, .prompt-label"
          ) || [])
        ].map((heading) => heading.textContent.trim()),
        settingsHeadingTextTransforms: [
          ...(settingsView?.querySelectorAll(
            ".model-output-title, .key-label, .passphrase-label, .prompt-label"
          ) || [])
        ].map((heading) => getComputedStyle(heading).textTransform),
        settingsHeadingFontFamilies: [
          ...(settingsView?.querySelectorAll(
            ".model-output-title, .key-label, .passphrase-label, .prompt-label"
          ) || [])
        ].map((heading) => getComputedStyle(heading).fontFamily),
        primarySettingsHeadingFontSizes: [
          ...(settingsView?.querySelectorAll(
            ".model-output-title, .key-label, .passphrase-label, .prompt-label"
          ) || [])
        ].map((heading) => getComputedStyle(heading).fontSize),
        keyClearTexts: [
          ...(root?.querySelectorAll(".key-clear") || [])
        ].map((button) => button.textContent.trim()),
        keyClearLabels: [
          ...(root?.querySelectorAll(".key-clear") || [])
        ].map((button) => button.getAttribute("aria-label")),
        keyClearTitles: [
          ...(root?.querySelectorAll(".key-clear") || [])
        ].map((button) => button.getAttribute("title")),
        keyClearIconCounts: [
          ...(root?.querySelectorAll(".key-clear") || [])
        ].map((button) => button.querySelectorAll(".key-clear-icon").length),
        keyClearIconPaths: [
          ...(root?.querySelectorAll(".key-clear-icon") || [])
        ].map((icon) =>
          [...icon.querySelectorAll("path")].map((path) => path.getAttribute("d"))
        ),
        keyClearButtonSizes: [
          ...(root?.querySelectorAll(".key-clear") || [])
        ].map((button) => {
          const style = getComputedStyle(button);
          return [style.width, style.height];
        }),
        panelBodyDisplay: root?.querySelector(".body")?.style.display || "",
        panelBodyText:
          root
            ?.querySelector(".body")
            ?.textContent?.replace(/\\s+/g, " ")
            .trim() || "",
        firstRunSetupCount:
          root?.querySelectorAll("[data-eyeword-first-run-setup]")
            ?.length || 0,
        firstRunModelStates: Object.fromEntries(
          [
            ...(root?.querySelectorAll(
              "[data-eyeword-onboarding-model]"
            ) || [])
          ].map((input) => [
            input.dataset.eyewordOnboardingModel,
            input.checked
          ])
        ),
        firstRunVisibleKeyProviders: [
          ...(root?.querySelectorAll(
            "[data-eyeword-onboarding-key-row]"
          ) || [])
        ]
          .filter((row) => !row.hidden)
          .map((row) => row.dataset.eyewordOnboardingKeyRow),
        firstRunVisibleKeyPlaceholders: [
          ...(root?.querySelectorAll(
            "[data-eyeword-onboarding-key-row]"
          ) || [])
        ]
          .filter((row) => !row.hidden)
          .map((row) => row.querySelector(".key-input")?.placeholder || ""),
        firstRunSaveButtonCount:
          root?.querySelectorAll("[data-eyeword-save-first-run-key]")
            ?.length || 0,
        firstRunPassphraseCount:
          root?.querySelectorAll("[data-eyeword-onboarding-passphrase]")
            ?.length || 0,
        firstRunPassphrasePlaceholders: [
          ...(root?.querySelectorAll(
            "[data-eyeword-onboarding-passphrase]"
          ) || [])
        ].map((input) => input.placeholder),
        firstRunUnlockButtonCount:
          root?.querySelectorAll("[data-eyeword-unlock-first-run-keys]")
            ?.length || 0,
        forgetKeysButtonCount:
          root
            ?.querySelector("[data-eyeword-first-run-setup]")
            ?.querySelectorAll("[data-eyeword-forget-keys]")?.length || 0,
        panelFontFamily:
          root?.querySelector(".panel")
            ? getComputedStyle(root.querySelector(".panel")).fontFamily
            : "",
        subtitleFontSize:
          root?.querySelector(".status")
            ? getComputedStyle(root.querySelector(".status")).fontSize
            : "",
        subtitleColor:
          root?.querySelector(".status")
            ? getComputedStyle(root.querySelector(".status")).color
            : "",
        subtitleFontFamily:
          root?.querySelector(".status")
            ? getComputedStyle(root.querySelector(".status")).fontFamily
            : "",
        subtitleText: root?.querySelector(".status")?.textContent || "",
        identitySeparatorCount:
          root?.querySelectorAll(".identity-separator")?.length || 0,
        identitySeparatorText:
          root?.querySelector(".identity-separator")?.textContent || "",
        identityDisplay:
          root?.querySelector(".identity")
            ? getComputedStyle(root.querySelector(".identity")).display
            : "",
        identityAlignItems:
          root?.querySelector(".identity")
            ? getComputedStyle(root.querySelector(".identity")).alignItems
            : "",
        identityFlexWrap:
          root?.querySelector(".identity")
            ? getComputedStyle(root.querySelector(".identity")).flexWrap
            : "",
        subtitleWhiteSpace:
          root?.querySelector(".status")
            ? getComputedStyle(root.querySelector(".status")).whiteSpace
            : "",
        headingColor:
          root?.querySelector(".name")
            ? getComputedStyle(root.querySelector(".name")).color
            : "",
        titleFontFamily:
          root?.querySelector(".name")
            ? getComputedStyle(root.querySelector(".name")).fontFamily
            : "",
        titleFontSize:
          root?.querySelector(".name")
            ? getComputedStyle(root.querySelector(".name")).fontSize
            : "",
        titleFontWeight:
          root?.querySelector(".name")
            ? getComputedStyle(root.querySelector(".name")).fontWeight
            : "",
        titleFontStyle:
          root?.querySelector(".name")
            ? getComputedStyle(root.querySelector(".name")).fontStyle
            : "",
        titleFontOpticalSizing:
          root?.querySelector(".name")
            ? getComputedStyle(root.querySelector(".name")).fontOpticalSizing
            : "",
        titleTagName: root?.querySelector(".name")?.tagName || "",
        titleAriaLabel:
          root?.querySelector(".name")?.getAttribute("aria-label") || "",
        titleIconCount: root?.querySelectorAll(".mark")?.length || 0,
        supportingTextColor:
          root?.querySelector(".status")
            ? getComputedStyle(root.querySelector(".status")).color
            : "",
        panelBackground:
          root?.querySelector(".panel")
            ? getComputedStyle(root.querySelector(".panel")).backgroundColor
            : "",
        panelColor:
          root?.querySelector(".panel")
            ? getComputedStyle(root.querySelector(".panel")).color
            : "",
        pageTheme: host?.dataset.eyewordPageTheme || "",
        extensionTheme: host?.dataset.eyewordTheme || "",
        hoverLabelBackground:
          root?.querySelector(".hover-label")
            ? getComputedStyle(root.querySelector(".hover-label"))
                .backgroundColor
            : "",
        toastBackground:
          root?.querySelector(".toast")
            ? getComputedStyle(root.querySelector(".toast")).backgroundColor
            : "",
        toastText:
          root?.querySelector(".toast")?.textContent?.trim() || "",
        toastDisplay:
          root?.querySelector(".toast")?.style.display || "",
        toastColor:
          root?.querySelector(".toast")
            ? getComputedStyle(root.querySelector(".toast")).color
            : "",
        toastActivation:
          root?.querySelector(".toast")?.dataset.activation || "",
        toastFontFamily:
          root?.querySelector(".toast")
            ? getComputedStyle(root.querySelector(".toast")).fontFamily
            : "",
        toastLeft:
          root?.querySelector(".toast")?.getBoundingClientRect().left || 0,
        toastBottomGap:
          root?.querySelector(".toast")
            ? window.innerHeight -
              root.querySelector(".toast").getBoundingClientRect().bottom
            : 0,
        toastTransform:
          root?.querySelector(".toast")
            ? getComputedStyle(root.querySelector(".toast")).transform
            : "",
        toastReadyDotCount:
          root?.querySelectorAll(".toast-ready-dot")?.length || 0,
        toastReadyDotColor:
          root?.querySelector(".toast-ready-dot")
            ? getComputedStyle(
                root.querySelector(".toast-ready-dot")
              ).backgroundColor
            : "",
        debugBackground: "",
        chipBackground:
          root?.querySelector(".chip")
            ? getComputedStyle(root.querySelector(".chip")).backgroundColor
            : "",
        chipColor:
          root?.querySelector(".chip")
            ? getComputedStyle(root.querySelector(".chip")).color
            : "",
        chipFontSize:
          root?.querySelector(".chip")
            ? getComputedStyle(root.querySelector(".chip")).fontSize
            : "",
        chipFontWeight:
          root?.querySelector(".chip")
            ? getComputedStyle(root.querySelector(".chip")).fontWeight
            : "",
        chipFontFamily:
          root?.querySelector(".chip")
            ? getComputedStyle(root.querySelector(".chip")).fontFamily
            : "",
        chipTextTransform:
          root?.querySelector(".chip")
            ? getComputedStyle(root.querySelector(".chip")).textTransform
            : "",
        chipRawTexts: [
          ...(root?.querySelectorAll(".chip, .provider-chip") || [])
        ].map((chip) => chip.textContent),
        providerChipFontSize:
          root?.querySelector(".provider-chip")
            ? getComputedStyle(root.querySelector(".provider-chip")).fontSize
            : "",
        providerChipFontWeight:
          root?.querySelector(".provider-chip")
            ? getComputedStyle(root.querySelector(".provider-chip")).fontWeight
            : "",
        providerChipFontFamily:
          root?.querySelector(".provider-chip")
            ? getComputedStyle(root.querySelector(".provider-chip"))
                .fontFamily
            : "",
        providerChipTextTransform:
          root?.querySelector(".provider-chip")
            ? getComputedStyle(root.querySelector(".provider-chip"))
                .textTransform
            : "",
        interLoaded: document.fonts.check('12px "Eyeword Inter"'),
        jetBrainsMonoLoaded: document.fonts.check(
          '200 11px "Visualese JetBrains Mono"'
        ),
        playwriteNoLoaded: document.fonts.check(
          '400 12px "Playwrite NO"'
        ),
        panelText: root?.querySelector(".panel")?.textContent?.replace(/\\s+/g, " ").trim() || "",
        chipCount: root?.querySelectorAll(".chip")?.length || 0,
        openaiText:
          root
            ?.querySelector('[data-eyeword-provider="openai"]')
            ?.textContent?.replace(/\\s+/g, " ")
            .trim() || "",
        geminiText:
          root
            ?.querySelector('[data-eyeword-provider="gemini"]')
            ?.textContent?.replace(/\\s+/g, " ")
            .trim() || "",
        providerChipCount:
          root?.querySelectorAll(".provider-chip")?.length || 0,
        loadingSheenCount:
          root?.querySelectorAll(".loading-sheen")?.length || 0,
        loadingSheenAnimationNames: [
          ...(root?.querySelectorAll(".loading-sheen") || [])
        ].map((element) => getComputedStyle(element).animationName),
        loadingSheenBackgroundImages: [
          ...(root?.querySelectorAll(".loading-sheen") || [])
        ].map((element) => getComputedStyle(element).backgroundImage),
        colorPaletteCount:
          root?.querySelectorAll(".color-palette")?.length || 0,
        colorPaletteBorderTopWidth:
          root?.querySelector(".color-palette")
            ? getComputedStyle(
                root.querySelector(".color-palette")
              ).borderTopWidth
            : "",
        colorPalettePaddingTop:
          root?.querySelector(".color-palette")
            ? getComputedStyle(root.querySelector(".color-palette")).paddingTop
            : "",
        colorPaletteMarginTop:
          root?.querySelector(".color-palette")
            ? getComputedStyle(root.querySelector(".color-palette")).marginTop
            : "",
        colorPaletteTitleCount:
          root?.querySelectorAll(".color-palette-title")?.length || 0,
        colorItemFontFamily:
          root?.querySelector(".color-item")
            ? getComputedStyle(root.querySelector(".color-item")).fontFamily
            : "",
        colorItemFontSize:
          root?.querySelector(".color-item")
            ? getComputedStyle(root.querySelector(".color-item")).fontSize
            : "",
        colorItemFontWeight:
          root?.querySelector(".color-item")
            ? getComputedStyle(root.querySelector(".color-item")).fontWeight
            : "",
        colorItemBackground:
          root?.querySelector(".color-item")
            ? getComputedStyle(root.querySelector(".color-item"))
                .backgroundColor
            : "",
        colorItemBorderRadius:
          root?.querySelector(".color-item")
            ? getComputedStyle(root.querySelector(".color-item")).borderRadius
            : "",
        chipBorderRadius:
          root?.querySelector(".chip")
            ? getComputedStyle(root.querySelector(".chip")).borderRadius
            : "",
        colorNames: [
          ...(root?.querySelectorAll(".color-name") || [])
        ].map((name) => name.textContent.trim()),
        colorNameFontFamilies: [
          ...(root?.querySelectorAll(".color-name") || [])
        ].map((name) => getComputedStyle(name).fontFamily),
        colorSwatchColors: [
          ...(root?.querySelectorAll(".color-swatch") || [])
        ].map((swatch) => getComputedStyle(swatch).backgroundColor),
        colorSwatchLabels: [
          ...(root?.querySelectorAll(".color-swatch") || [])
        ].map((swatch) => swatch.getAttribute("aria-label")),
        colorSwatchWidths: [
          ...(root?.querySelectorAll(".color-swatch") || [])
        ].map((swatch) => getComputedStyle(swatch).width),
        colorSwatchHeights: [
          ...(root?.querySelectorAll(".color-swatch") || [])
        ].map((swatch) => getComputedStyle(swatch).height),
        colorSwatchBoxShadows: [
          ...(root?.querySelectorAll(".color-swatch") || [])
        ].map((swatch) => getComputedStyle(swatch).boxShadow),
        colorItemChildOrders: [
          ...(root?.querySelectorAll(".color-item") || [])
        ].map((item) =>
          [...item.children].map((child) => child.className).join(",")
        ),
        localColorCount:
          root?.querySelectorAll(
            '[data-eyeword-provider="local"] .color-item'
          )?.length || 0,
        openaiColorCount:
          root?.querySelectorAll(
            '[data-eyeword-provider="openai"] .color-item'
          )?.length || 0,
        geminiColorCount:
          root?.querySelectorAll(
            '[data-eyeword-provider="gemini"] .color-item'
          )?.length || 0,
        previewCount:
          root?.querySelectorAll(".selected-preview")?.length || 0,
        previewWidth:
          root?.querySelector(".selected-preview")
            ?.getBoundingClientRect().width || 0,
        previewLeft:
          root?.querySelector(".selected-preview")
            ?.getBoundingClientRect().left || 0,
        thumbnailCount:
          root?.querySelectorAll(".thumbnail")?.length || 0,
        previewImageLeft:
          root?.querySelector(".selected-preview img")
            ?.getBoundingClientRect().left || 0,
        previewImageWidth:
          root?.querySelector(".selected-preview img")
            ?.getBoundingClientRect().width || 0,
        previewImageHeight:
          root?.querySelector(".selected-preview img")
            ?.getBoundingClientRect().height || 0,
        previewImageNaturalWidth:
          root?.querySelector(".selected-preview img")?.naturalWidth || 0,
        previewImageNaturalHeight:
          root?.querySelector(".selected-preview img")?.naturalHeight || 0,
        previewImageObjectFit:
          root?.querySelector(".selected-preview img")
            ? getComputedStyle(
                root.querySelector(".selected-preview img")
              ).objectFit
            : "",
        previewBottom:
          root?.querySelector(".selected-preview")
            ?.getBoundingClientRect().bottom || 0,
        localCardTop:
          root
            ?.querySelector('[data-eyeword-provider="local"]')
            ?.getBoundingClientRect().top || 0,
        openaiCardTop:
          root
            ?.querySelector('[data-eyeword-provider="openai"]')
            ?.getBoundingClientRect().top || 0,
        localCardPadding:
          root?.querySelector('[data-eyeword-provider="local"]')
            ? getComputedStyle(
                root.querySelector('[data-eyeword-provider="local"]')
              ).padding
            : "",
        openaiCardPadding:
          root?.querySelector('[data-eyeword-provider="openai"]')
            ? getComputedStyle(
                root.querySelector('[data-eyeword-provider="openai"]')
              ).padding
            : "",
        localHeaderFontSize:
          root?.querySelector(
            '[data-eyeword-provider="local"] .provider-name'
          )
            ? getComputedStyle(
                root.querySelector(
                  '[data-eyeword-provider="local"] .provider-name'
                )
              ).fontSize
            : "",
        openaiHeaderFontSize:
          root?.querySelector(
            '[data-eyeword-provider="openai"] .provider-name'
          )
            ? getComputedStyle(
                root.querySelector(
                  '[data-eyeword-provider="openai"] .provider-name'
                )
              ).fontSize
            : "",
        providerTitleOpacities: [
          ...(root?.querySelectorAll(".provider-name") || [])
        ].map((title) => getComputedStyle(title).opacity),
        providerNameCount:
          root?.querySelectorAll(".provider-name")?.length || 0,
        providerInfoCount:
          root?.querySelectorAll(".provider-info")?.length || 0,
        providerInfoLabels: [
          ...(root?.querySelectorAll(".provider-info") || [])
        ].map((button) => button.getAttribute("aria-label")),
        providerTooltipOpacities: [
          ...(root?.querySelectorAll(".provider-tooltip") || [])
        ].map((tooltip) => getComputedStyle(tooltip).opacity),
        providerCardBorderWidths: [
          ...(root?.querySelectorAll(".provider-card") || [])
        ].map((card) => getComputedStyle(card).borderWidth),
        dividerCount:
          root?.querySelectorAll(".results-divider")?.length || 0,
        dividerHeight:
          root?.querySelector(".results-divider")
            ?.getBoundingClientRect().height || 0,
        modelDividerCount:
          root?.querySelectorAll(".provider-divider")?.length || 0,
        modelDividerHeights: [
          ...(root?.querySelectorAll(".provider-divider") || [])
        ].map((divider) => divider.getBoundingClientRect().height),
        customPromptValue:
          root?.querySelector("[data-eyeword-custom-prompt]")?.value || "",
        customPromptColor:
          root?.querySelector("[data-eyeword-custom-prompt]")
            ? getComputedStyle(
                root.querySelector("[data-eyeword-custom-prompt]")
              ).color
            : "",
        saveButtonStyles:
          root?.querySelector("[data-eyeword-save-keys]")
            ? (() => {
                const button = root.querySelector(
                  "[data-eyeword-save-keys]"
                );
                const style = getComputedStyle(button);
                return {
                  height: style.height,
                  fontSize: style.fontSize,
                  paddingLeft: style.paddingLeft,
                  paddingRight: style.paddingRight
                };
              })()
            : null,
        settingsFooterBorderTopWidth:
          root?.querySelector(".settings-footer")
            ? getComputedStyle(
                root.querySelector(".settings-footer")
              ).borderTopWidth
            : "",
        modelOutputStates: Object.fromEntries(
          [...(root?.querySelectorAll("[data-eyeword-model-output]") || [])]
            .map((input) => [input.dataset.eyewordModelOutput, input.checked])
        ),
        modelToggleInputTypes: [
          ...(root?.querySelectorAll("[data-eyeword-model-output]") || [])
        ].map((input) => input.type),
        visibleApiKeyProviders: [
          ...(root?.querySelectorAll("[data-eyeword-key]") || [])
        ].map((input) => input.dataset.eyewordKey),
        visibleApiKeyPlaceholders: [
          ...(root?.querySelectorAll("[data-eyeword-key]") || [])
        ].map((input) => input.placeholder),
        passphraseInputCount:
          settingsView?.querySelectorAll("[data-eyeword-passphrase]")
            ?.length || 0,
        passphraseInputTypes: [
          ...(settingsView?.querySelectorAll("[data-eyeword-passphrase]") || [])
        ].map((input) => input.type),
        cloudDisclosureTexts: [
          ...(settingsView?.querySelectorAll(".cloud-disclosure") || [])
        ].map((element) => element.textContent.replace(/\\s+/g, " ").trim()),
        modelToggleGroupColumns:
          root?.querySelector(".model-toggle-group")
            ? getComputedStyle(
                root.querySelector(".model-toggle-group")
              ).gridTemplateColumns
            : "",
        modelToggleGroupRole:
          root?.querySelector(".model-toggle-group")?.getAttribute("role") ||
          "",
        modelToggleGroupSlot:
          root
            ?.querySelector(".model-toggle-group")
            ?.getAttribute("data-slot") || "",
        modelToggleGroupBorderWidth:
          root?.querySelector(".model-toggle-group")
            ? getComputedStyle(
                root.querySelector(".model-toggle-group")
              ).borderWidth
            : "",
        modelToggleGroupWidth:
          root?.querySelector(".model-toggle-group")
            ?.getBoundingClientRect().width || 0,
        modelToggleItemLabels: [
          ...(root?.querySelectorAll(".model-toggle-label") || [])
        ].map((label) => label.textContent.trim()),
        modelToggleItemSlots: [
          ...(root?.querySelectorAll(".model-toggle-item") || [])
        ].map((item) => item.getAttribute("data-slot")),
        modelToggleItemRects: [
          ...(root?.querySelectorAll(".model-toggle-item") || [])
        ].map((item) => {
          const rect = item.getBoundingClientRect();
          return {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom
          };
        }),
        debugConsoleCount:
          root?.querySelectorAll(".debug-console, .debug-toggle, .debug-drawer")
            ?.length || 0,
        debugStage: diagnostics
          ? "Eyeword · " + diagnostics.currentStage
          : "",
        debugOpen: "",
        debugText: (diagnostics?.entries || [])
          .map((entry) => entry.event + " " + entry.details)
          .join("\\n"),
        hostVersion: host?.dataset.eyewordVersion || "",
        rootCount: document.querySelectorAll("#eyeword-session-root").length,
        pageStyleCount: document.querySelectorAll("#eyeword-session-page-style").length,
        bookmarkClasses: [...document.querySelectorAll("img")].filter((image) =>
          /bookmark/i.test(image.className)
        ).length,
        diagnostics,
        test: globalThis.__eyewordTest
      };
    })()
  `);
}

await test("manifest limits permanent network access and declares source-image access as optional", async () => {
  const manifest = JSON.parse(
    await readFile(join(extensionDir, "manifest.json"), "utf8")
  );
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, "Visualese — Visual Describer");
  assert.equal(manifest.version, "1.0.1");
  assert.equal(manifest.action.default_title, "Toggle Visualese");
  assert.deepEqual(manifest.permissions, ["activeTab", "scripting", "storage"]);
  assert.deepEqual(manifest.host_permissions, [
    "https://api.openai.com/*",
    "https://generativelanguage.googleapis.com/*"
  ]);
  assert.deepEqual(manifest.optional_host_permissions, [
    "http://*/*",
    "https://*/*"
  ]);
  assert.deepEqual(manifest.web_accessible_resources, [
    {
      resources: [
        "assets/inter-latin-400-800.woff2",
        "assets/jetbrains-mono-extra-light.woff2",
        "assets/playwrite-no-variable.woff2"
      ],
      matches: ["http://*/*", "https://*/*"]
    }
  ]);
  assert.equal("content_scripts" in manifest, false);
});

await test("source encrypts API keys without webpage persistence, embedded secrets, or bookmark state", async () => {
  const [background, content] = await Promise.all([
    readFile(join(extensionDir, "background.js"), "utf8"),
    readFile(join(extensionDir, "content.js"), "utf8")
  ]);
  const source = `${background}\n${content}`;

  for (const forbidden of [
    "indexedDB",
    "localStorage",
    "sessionStorage",
    "XMLHttpRequest",
    "sk-proj-",
    "AIzaSy",
    "BOOKMARK_CLASS",
    "const bookmarks",
    "bookmarks.get",
    "bookmarks.set"
  ]) {
    assert.equal(source.includes(forbidden), false, `Found ${forbidden}`);
  }
  assertIncludes(background, "chrome.storage.local");
  assertIncludes(background, "ENCRYPTED_CLOUD_KEYS_STORAGE_KEY");
  assertIncludes(background, 'name: "AES-GCM"');
  assertIncludes(background, 'name: "PBKDF2"');
  assertIncludes(background, 'hash: "SHA-256"');
  assertIncludes(background, "KEY_DERIVATION_ITERATIONS = 250_000");
  assertIncludes(background, "crypto.getRandomValues(new Uint8Array(16))");
  assertIncludes(background, "crypto.getRandomValues(new Uint8Array(12))");
  assertIncludes(background, 'accessLevel: "TRUSTED_CONTEXTS"');
  assertIncludes(content, "data-eyeword-passphrase");
  assertIncludes(content, "Passphrase");
  assertIncludes(content, "Forget saved API key");
  assertIncludes(background, "CUSTOM_PROMPT_STORAGE_KEY");
  assert.equal(/console\.(warn|error)/.test(source), false);
  assert.equal(/fetch\s*\(\s*[`'"]https?:/i.test(content), false);
});

await test("source uses the scaled full image plus GPT and Gemini analysis", async () => {
  const [background, content] = await Promise.all([
    readFile(join(extensionDir, "background.js"), "utf8"),
    readFile(join(extensionDir, "content.js"), "utf8")
  ]);
  assertIncludes(background, "captureVisibleTab");
  assertIncludes(background, "EYEWORD_PREPARE_PAUSED_VIDEO_FRAME");
  assertIncludes(background, "EYEWORD_PREPARE_PAUSED_GIF_FRAME");
  assertIncludes(background, "EYEWORD_PREPARE_FULL_IMAGE");
  assertIncludes(background, "createImageBitmap");
  assertIncludes(background, "OffscreenCanvas");
  assertIncludes(background, "MAX_ANALYSIS_EDGE = 768");
  assertIncludes(background, 'credentials: "omit"');
  assertIncludes(content, "prepareSelectedImage");
  assertIncludes(content, "preparePausedVideoFrame");
  assertIncludes(content, "preparePausedGifFrame");
  assertIncludes(content, "isGifImage");
  assertIncludes(content, "prepareSelectedVisual");
  assertIncludes(
    content,
    "Visualese is on. Hover & click to describe."
  );
  assertIncludes(content, "persistent: true");
  assertIncludes(content, "activationToastVisible");
  assertIncludes(content, "hideToast();");
  assert.equal(
    content.includes(
      "Visualese is on · Hover, then click an image · Esc to exit"
    ),
    false
  );
  assertIncludes(content, "HTMLVideoElement");
  assertIncludes(content, "setPointerCapture");
  assertIncludes(content, "panel.drag-start");
  assertIncludes(content, 'value: imageBlob');
  assertIncludes(content, "baseSession.clone");
  assertIncludes(content, "omitResponseConstraintInput: true");
  assertIncludes(content, "IMAGE_PREP_TIMEOUT_MS = 15000");
  assertIncludes(content, "PROMPT_TIMEOUT_MS = 90000");
  assertIncludes(content, "getDiagnostics()");
  assert.equal(content.includes('class="debug-console"'), false);
  assert.equal(content.includes('class="debug-toggle"'), false);
  assert.equal(content.includes('class="debug-drawer"'), false);
  assert.equal(content.includes("Copy logs"), false);
  assertIncludes(content, "professional-visual-analysis-v2");
  assertIncludes(content, "Never use an unqualified generic label");
  assert.equal(content.includes("Technical breakdown"), false);
  assert.equal(content.includes("Compare models"), false);
  assert.equal(content.includes("Each model receives"), false);
  assert.equal(content.includes("data-eyeword-details"), false);
  assert.equal(content.includes("Fast · reasoning none"), false);
  assert.equal(content.includes("Fast · minimal thinking"), false);
  assert.equal(content.includes("Completed in"), false);
  assert.equal(
    content.includes("Chrome's on-device model is inspecting"),
    false
  );
  assert.equal(content.includes("Cloud comparisons run only"), false);
  assertIncludes(background, "[Visualese:background]");
  assertIncludes(background, '"gpt-5.6-sol"');
  assertIncludes(background, 'reasoning: { effort: "none" }');
  assertIncludes(background, "gemini-3.6-flash:generateContent");
  assertIncludes(background, 'thinkingLevel: "minimal"');
  assertIncludes(background, 'mimeType: "APPLICATION_JSON"');
  assert.equal(background.includes('mimeType: "application/json"'), false);
  assertIncludes(background, '"x-goog-api-key"');
  assertIncludes(background, "EYEWORD_ANALYZE_CLOUD");
  assertIncludes(background, "EYEWORD_GET_API_KEY_STATUS");
  assertIncludes(background, "EYEWORD_GET_RUNTIME_INFO");
  assertIncludes(background, "EYEWORD_SET_API_KEYS");
  assertIncludes(background, "EYEWORD_SET_MODEL_OUTPUTS");
  assertIncludes(background, "EYEWORD_CLEAR_API_KEY");
  assertIncludes(background, "MODEL_OUTPUTS_STORAGE_KEY");
  assertIncludes(content, "runConfiguredCloudProviders");
  assertIncludes(content, "modelCardMarkup");
  assertIncludes(content, "Taking a look...");
  assertIncludes(content, 'class="provider-state loading-sheen"');
  assertIncludes(content, "@keyframes loading-sheen");
  assertIncludes(content, "linear-gradient(");
  assertIncludes(content, "110deg");
  assertIncludes(content, "background-clip: text");
  assert.equal(
    content.includes("Finding the best terms to describe the image"),
    false
  );
  assert.equal(content.includes("Analyzing the selected image"), false);
  assertIncludes(content, "selectedPreviewMarkup");
  assertIncludes(content, 'class="provider-info"');
  assertIncludes(content, 'class="results-divider"');
  assertIncludes(content, "data-eyeword-model-output");
  assertIncludes(content, 'data-slot="toggle-group"');
  assertIncludes(content, 'data-slot="toggle-group-item"');
  assertIncludes(content, 'class="model-toggle-group"');
  assert.equal(content.includes('role="switch"'), false);
  assertIncludes(content, 'data-slot="card"');
  assertIncludes(content, 'data-slot="button"');
  assertIncludes(content, 'data-slot="badge"');
  assertIncludes(content, "--muted-foreground:");
  assertIncludes(content, "--radius:");
  assertIncludes(content, "data-eyeword-custom-prompt");
  assertIncludes(content, "analysis.prompt-prepared");
  assert.equal(
    content.includes("Follow the user's requested descriptor count"),
    false
  );
  assertIncludes(content, 'state.customPrompt.trim() ? "" : systemPrompt');
  assertIncludes(background, "...(message.systemPrompt");
  assertIncludes(content, "customResponseSchema");
  assertIncludes(content, "minItems: 1");
  assertIncludes(content, "maxItems: 20");
  assertIncludes(content, "normalizeHexColor");
  assertIncludes(content, "normalizeColors");
  assertIncludes(content, "colorPaletteMarkup");
  assertIncludes(content, 'class="color-swatch"');
  assert.equal(
    content.includes('<div class="color-palette-title">'),
    false
  );
  assertIncludes(content, 'required: ["keywords", "colors"]');
  assertIncludes(content, 'class="settings-toggle"');
  assertIncludes(content, 'class="settings-view"');
  assertIncludes(content, 'mode: globalThis.__eyewordTest ? "open" : "closed"');
  assert.equal(content.includes('value: image }'), false);
  assert.equal(content.includes("apiKey,"), false);
});

await test("source bundles Inter, JetBrains Mono, and Playwrite Norge while keeping color limited to grayscale plus the ready indicator", async () => {
  const [content, background] = await Promise.all([
    readFile(join(extensionDir, "content.js"), "utf8"),
    readFile(join(extensionDir, "background.js"), "utf8")
  ]);
  const visualSource = `${content}\n${background}`;
  const fontFile = await stat(
    join(extensionDir, "assets/inter-latin-400-800.woff2")
  );
  const licenseFile = await stat(
    join(extensionDir, "assets/INTER-OFL.txt")
  );
  const monoFontFile = await stat(
    join(extensionDir, "assets/jetbrains-mono-extra-light.woff2")
  );
  const monoLicenseFile = await stat(
    join(extensionDir, "assets/JETBRAINS-MONO-OFL.txt")
  );
  const playwriteFontFile = await stat(
    join(extensionDir, "assets/playwrite-no-variable.woff2")
  );
  const playwriteLicenseFile = await stat(
    join(extensionDir, "assets/PLAYWRITE-NO-OFL.txt")
  );
  assert.ok(fontFile.size > 10_000);
  assert.ok(licenseFile.size > 1_000);
  assert.ok(monoFontFile.size > 10_000);
  assert.ok(monoLicenseFile.size > 1_000);
  assert.ok(playwriteFontFile.size > 10_000);
  assert.ok(playwriteLicenseFile.size > 1_000);
  assertIncludes(content, '@font-face');
  assertIncludes(content, 'font-family: "Eyeword Inter"');
  assertIncludes(content, "assets/inter-latin-400-800.woff2");
  assertIncludes(content, 'font-family: "Visualese JetBrains Mono"');
  assertIncludes(content, "assets/jetbrains-mono-extra-light.woff2");
  assertIncludes(content, 'font-family: "Playwrite NO"');
  assertIncludes(content, "font-optical-sizing: auto");
  assertIncludes(content, "assets/playwrite-no-variable.woff2");
  assert.equal(content.includes('class="mark"'), false);
  assertIncludes(content, "text-transform: uppercase");
  assert.equal(/ui-monospace|SFMono|Menlo|Consolas/.test(content), false);

  for (const color of visualSource.match(/#[0-9a-f]{6}/gi) || []) {
    if (color.toLowerCase() === "#22c55e") {
      continue;
    }
    const channels = [
      Number.parseInt(color.slice(1, 3), 16),
      Number.parseInt(color.slice(3, 5), 16),
      Number.parseInt(color.slice(5, 7), 16)
    ];
    assert.equal(
      channels[0] === channels[1] && channels[1] === channels[2],
      true,
      `Non-grayscale UI color found: ${color}`
    );
  }
  for (const color of visualSource.match(/rgba?\([^)]+\)/gi) || []) {
    const channels = color
      .match(/[\d.]+/g)
      .slice(0, 3)
      .map(Number);
    if (
      channels[0] === 34 &&
      channels[1] === 197 &&
      channels[2] === 94
    ) {
      continue;
    }
    assert.equal(
      channels[0] === channels[1] && channels[1] === channels[2],
      true,
      `Non-grayscale UI color found: ${color}`
    );
  }
});

await test("background: API keys are encrypted at rest and usable only while unlocked", async () => {
  const harness = await createBackgroundMessageHarness();
  const runtimeInfo = await harness.sendMessage({
    type: "EYEWORD_GET_RUNTIME_INFO"
  });
  assert.deepEqual(runtimeInfo, {
    ok: true,
    version: "1.0.1",
    storageLocalAvailable: true
  });

  const initialStatus = await harness.sendMessage({
    type: "EYEWORD_GET_API_KEY_STATUS"
  });
  assert.equal(initialStatus.customPrompt, restoredCustomPrompt);
  assert.equal(
    harness.localValues.eyewordCustomPrompt,
    restoredCustomPrompt
  );

  const saved = await harness.sendMessage({
    type: "EYEWORD_SET_API_KEYS",
    keys: {
      openai: "eyeword-background-test-key",
      gemini: ""
    },
    passphrase: "test-passphrase",
    customPrompt: ""
  });
  assert.deepEqual(saved, {
    ok: true,
    configured: { openai: true, gemini: false },
    locked: false,
    needsMigration: false,
    customPrompt: "",
    modelOutputs: allModelOutputs
  });
  assert.equal("visualeseCloudApiKeys" in harness.localValues, false);
  assert.equal("eyewordCloudApiKeys" in harness.localValues, false);
  const encrypted = harness.localValues.eyewordEncryptedCloudApiKeys;
  assert.equal(encrypted.version, 1);
  assert.deepEqual({ ...encrypted.configured }, {
    openai: true,
    gemini: false
  });
  assert.equal(encrypted.kdf.name, "PBKDF2");
  assert.equal(encrypted.kdf.hash, "SHA-256");
  assert.equal(encrypted.kdf.iterations, 250_000);
  assert.equal(encrypted.cipher.name, "AES-GCM");
  assert.equal(
    JSON.stringify(encrypted).includes("eyeword-background-test-key"),
    false
  );
  assert.deepEqual(
    { ...harness.sessionValues.eyewordUnlockedCloudApiKeys.keys },
    { openai: "eyeword-background-test-key", gemini: "" }
  );

  const status = await harness.sendMessage({
    type: "EYEWORD_GET_API_KEY_STATUS"
  });
  assert.deepEqual(status, {
    ok: true,
    configured: { openai: true, gemini: false },
    locked: false,
    needsMigration: false,
    customPrompt: "",
    modelOutputs: allModelOutputs
  });

  const cleared = await harness.sendMessage({
    type: "EYEWORD_CLEAR_API_KEY",
    provider: "openai"
  });
  assert.deepEqual(cleared, {
    ok: true,
    configured: { openai: false, gemini: false },
    locked: false,
    needsMigration: false
  });
  assert.equal("eyewordEncryptedCloudApiKeys" in harness.localValues, false);
  assert.equal("eyewordUnlockedCloudApiKeys" in harness.sessionValues, false);
});

await test("background: encrypted API keys lock after an update and unlock with the passphrase", async () => {
  const persistentLocalValues = {};
  const persistentSessionValues = {};
  const firstWorker = await createBackgroundMessageHarness({
    localValues: persistentLocalValues,
    sessionValues: persistentSessionValues
  });
  const saved = await firstWorker.sendMessage({
    type: "EYEWORD_SET_API_KEYS",
    keys: {
      openai: "persistent-openai-key",
      gemini: "persistent-gemini-key"
    },
    passphrase: "persistent-passphrase",
    customPrompt: "Prioritize typographic microstructure.",
    modelOutputs: {
      openai: true,
      gemini: false
    }
  });
  assert.deepEqual(saved, {
    ok: true,
    configured: { openai: true, gemini: true },
    locked: false,
    needsMigration: false,
    customPrompt: "Prioritize typographic microstructure.",
    modelOutputs: {
      openai: true,
      gemini: false
    }
  });

  const reloadedWorker = await createBackgroundMessageHarness({
    localValues: persistentLocalValues,
    sessionValues: persistentSessionValues
  });
  const statusAfterReload = await reloadedWorker.sendMessage({
    type: "EYEWORD_GET_API_KEY_STATUS"
  });
  assert.deepEqual(statusAfterReload, {
    ok: true,
    configured: { openai: true, gemini: true },
    locked: false,
    needsMigration: false,
    customPrompt: "Prioritize typographic microstructure.",
    modelOutputs: {
      openai: true,
      gemini: false
    }
  });
  assert.equal("visualeseCloudApiKeys" in reloadedWorker.localValues, false);
  assert.equal(
    JSON.stringify(reloadedWorker.localValues).includes(
      "persistent-openai-key"
    ),
    false
  );
  assert.equal(
    reloadedWorker.localValues.eyewordCustomPrompt,
    "Prioritize typographic microstructure."
  );
  assert.deepEqual(
    { ...reloadedWorker.localValues.eyewordModelOutputs },
    {
    openai: true,
    gemini: false
    }
  );

  const updatedWorker = await createBackgroundMessageHarness({
    localValues: persistentLocalValues,
    sessionValues: {}
  });
  const statusAfterUpdate = await updatedWorker.sendMessage({
    type: "EYEWORD_GET_API_KEY_STATUS"
  });
  assert.deepEqual(statusAfterUpdate, {
    ok: true,
    configured: { openai: true, gemini: true },
    locked: true,
    needsMigration: false,
    customPrompt: "Prioritize typographic microstructure.",
    modelOutputs: {
      openai: true,
      gemini: false
    }
  });
  assert.equal(
    JSON.stringify(updatedWorker.localValues).includes(
      "persistent-openai-key"
    ),
    false
  );

  const wrongPassphrase = await updatedWorker.sendMessage({
    type: "EYEWORD_UNLOCK_API_KEYS",
    passphrase: "incorrect-passphrase"
  });
  assert.deepEqual(wrongPassphrase, {
    ok: false,
    error: "Passphrase is incorrect."
  });

  const unlocked = await updatedWorker.sendMessage({
    type: "EYEWORD_UNLOCK_API_KEYS",
    passphrase: "persistent-passphrase"
  });
  assert.deepEqual(unlocked, {
    ok: true,
    configured: { openai: true, gemini: true },
    locked: false,
    needsMigration: false
  });
  assert.deepEqual(
    { ...updatedWorker.sessionValues.eyewordUnlockedCloudApiKeys.keys },
    {
      openai: "persistent-openai-key",
      gemini: "persistent-gemini-key"
    }
  );
});

await test("background: model selection is normalized to exactly one provider", async () => {
  const harness = await createBackgroundMessageHarness();
  const ambiguous = await harness.sendMessage({
    type: "EYEWORD_SET_MODEL_OUTPUTS",
    modelOutputs: {
      openai: true,
      gemini: true
    }
  });
  assert.deepEqual(ambiguous, {
    ok: true,
    modelOutputs: {
      openai: true,
      gemini: false
    }
  });

  const gemini = await harness.sendMessage({
    type: "EYEWORD_SET_MODEL_OUTPUTS",
    modelOutputs: {
      openai: false,
      gemini: true
    }
  });
  assert.deepEqual(gemini, {
    ok: true,
    modelOutputs: {
      openai: false,
      gemini: true
    }
  });
});

await test("background: legacy plaintext keys require passphrase migration", async () => {
  const localValues = {};
  const sessionValues = {
    eyewordCloudApiKeys: {
      openai: "legacy-openai-key",
      gemini: ""
    }
  };
  const harness = await createBackgroundMessageHarness({
    localValues,
    sessionValues
  });
  const status = await harness.sendMessage({
    type: "EYEWORD_GET_API_KEY_STATUS"
  });

  assert.deepEqual(status, {
    ok: true,
    configured: { openai: true, gemini: false },
    locked: true,
    needsMigration: true,
    customPrompt: restoredCustomPrompt,
    modelOutputs: allModelOutputs
  });
  assert.deepEqual({ ...harness.sessionValues.eyewordCloudApiKeys }, {
    openai: "legacy-openai-key",
    gemini: ""
  });

  const migrated = await harness.sendMessage({
    type: "EYEWORD_UNLOCK_API_KEYS",
    passphrase: "migration-passphrase"
  });
  assert.deepEqual(migrated, {
    ok: true,
    configured: { openai: true, gemini: false },
    locked: false,
    needsMigration: false
  });
  assert.equal("eyewordCloudApiKeys" in harness.sessionValues, false);
  assert.equal("visualeseCloudApiKeys" in harness.localValues, false);
  assert.equal(
    JSON.stringify(harness.localValues).includes("legacy-openai-key"),
    false
  );
  assert.equal(
    typeof harness.localValues.eyewordEncryptedCloudApiKeys.ciphertext,
    "string"
  );
});

await test("background: Gemini sends the structured-output MIME enum accepted by v1beta", async () => {
  let requestUrl = "";
  let requestHeaders = {};
  let requestBody = null;
  const harness = await createBackgroundMessageHarness({
    async fetch(url, options) {
      requestUrl = String(url);
      requestHeaders = options.headers;
      requestBody = JSON.parse(options.body);
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      keywords: [
                        "directional hard-light modeling",
                        "compressed telephoto perspective",
                        "asymmetric negative-space balance",
                        "low-key tonal separation",
                        "selective chromatic contrast",
                        "shallow depth-plane isolation"
                      ]
                    })
                  }
                ]
              }
            }
          ]
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
  });

  await harness.sendMessage({
    type: "EYEWORD_SET_API_KEYS",
    keys: { openai: "", gemini: "test-gemini-session-key" },
    passphrase: "gemini-test-passphrase",
    customPrompt: ""
  });
  const response = await harness.sendMessage({
    type: "EYEWORD_ANALYZE_CLOUD",
    provider: "gemini",
    imageDataUrl: "data:image/jpeg;base64,AA==",
    systemPrompt: "Analyze the visual system.",
    userPrompt: "Return only precise technical descriptors.",
    responseSchema: {
      type: "object",
      properties: {
        keywords: {
          type: "array",
          items: { type: "string" }
        }
      },
      required: ["keywords"]
    },
    requestId: 1
  });

  assert.equal(response.ok, true);
  assert.match(requestUrl, /gemini-3\.6-flash:generateContent$/);
  assert.equal(requestHeaders["x-goog-api-key"], "test-gemini-session-key");
  assert.equal(
    requestBody.generationConfig.responseFormat.text.mimeType,
    "APPLICATION_JSON"
  );
  assert.equal(
    requestBody.generationConfig.responseFormat.text.schema.type,
    "object"
  );
  assert.equal(
    requestBody.generationConfig.thinkingConfig.thinkingLevel,
    "minimal"
  );
  assert.equal(
    requestBody.contents[0].parts[1].inline_data.mime_type,
    "image/jpeg"
  );
  assert.equal(requestBody.contents[0].parts[1].inline_data.data, "AA==");
});

await test("background: custom mode sends no added system prompt to cloud APIs", async () => {
  const requestBodies = {};
  const descriptors = JSON.stringify({
    keywords: ["tonal compression", "edge tension"]
  });
  const harness = await createBackgroundMessageHarness({
    async fetch(url, options) {
      const provider = String(url).includes("openai.com")
        ? "openai"
        : "gemini";
      requestBodies[provider] = JSON.parse(options.body);
      const payload =
        provider === "openai"
          ? { output_text: descriptors }
          : {
              candidates: [
                {
                  content: {
                    parts: [{ text: descriptors }]
                  }
                }
              ]
            };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
  });
  await harness.sendMessage({
    type: "EYEWORD_SET_API_KEYS",
    keys: {
      openai: "test-openai-session-key",
      gemini: "test-gemini-session-key"
    },
    passphrase: "cloud-test-passphrase",
    customPrompt: ""
  });

  const exactPrompt =
    "Return exactly two descriptors, each containing one or two words.";
  const responseSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      keywords: {
        type: "array",
        minItems: 1,
        maxItems: 20,
        items: { type: "string" }
      }
    },
    required: ["keywords"]
  };
  for (const provider of ["openai", "gemini"]) {
    const response = await harness.sendMessage({
      type: "EYEWORD_ANALYZE_CLOUD",
      provider,
      imageDataUrl: "data:image/jpeg;base64,AA==",
      systemPrompt: "",
      userPrompt: exactPrompt,
      responseSchema,
      requestId: provider === "openai" ? 1 : 2
    });
    assert.equal(response.ok, true);
  }

  assert.equal(requestBodies.openai.input.length, 1);
  assert.equal(requestBodies.openai.input[0].role, "user");
  assert.equal(
    requestBodies.openai.input[0].content[0].text,
    exactPrompt
  );
  assert.equal("system_instruction" in requestBodies.gemini, false);
  assert.equal(
    requestBodies.gemini.contents[0].parts[0].text,
    exactPrompt
  );
});

const fixtureServer = await startFixtureServer();
let browserRun;

try {
  browserRun = await startBrowser(fixtureServer.origin);
  const browserErrors = [];
  browserRun.client.on("Runtime.exceptionThrown", (event) => {
    browserErrors.push(event.exceptionDetails?.text || "Runtime exception");
  });
  browserRun.client.on("Runtime.consoleAPICalled", (event) => {
    if (event.type === "error" || event.type === "warning") {
      browserErrors.push(`Console ${event.type}`);
    }
  });

  await test("browser: a light website produces dark Visualese surfaces", async () => {
    await navigate(browserRun, "success");
    const state = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.extensionTheme === "dark" ? value : null;
    });

    assert.equal(state.pageTheme, "light");
    assert.equal(state.extensionTheme, "dark");
    assert.equal(state.panelBackground, "rgb(10, 10, 10)");
    assert.equal(state.panelColor, "rgba(255, 255, 255, 0.5)");
    assert.equal(state.headingColor, "rgba(255, 255, 255, 0.9)");
    assert.match(state.titleFontFamily, /Playwrite NO/i);
    assert.equal(state.titleFontSize, "13px");
    assert.equal(state.titleFontWeight, "400");
    assert.equal(state.titleFontStyle, "normal");
    assert.equal(state.titleFontOpticalSizing, "auto");
    assert.equal(state.titleIconCount, 0);
    assert.equal(state.playwriteNoLoaded, true);
    assert.equal(state.identityDisplay, "flex");
    assert.equal(state.identityAlignItems, "baseline");
    assert.equal(state.identityFlexWrap, "nowrap");
    assert.equal(state.subtitleWhiteSpace, "nowrap");
    assert.equal(state.subtitleText, "the language of visuals");
    assert.equal(state.identitySeparatorCount, 1);
    assert.equal(state.identitySeparatorText, "•");
    assert.ok(state.panelHeaderHeight <= 50);
    assert.equal(
      state.supportingTextColor,
      "rgb(163, 163, 163)"
    );
    assert.equal(state.subtitleFontSize, "11px");
    assert.equal(state.subtitleColor, "rgb(163, 163, 163)");
    assert.match(state.subtitleFontFamily, /Playwrite NO/i);
    assert.equal(state.hoverLabelBackground, "rgb(10, 10, 10)");
    assert.equal(state.toastBackground, "rgb(10, 10, 10)");
    assert.equal(
      state.toastText,
      "Visualese is on. Hover & click to describe."
    );
    assert.equal(state.toastDisplay, "flex");
    assert.equal(state.toastColor, "rgba(255, 255, 255, 0.8)");
    assert.equal(state.toastActivation, "true");
    assert.doesNotMatch(state.toastText, /Eyeword is/);
    assert.match(state.toastFontFamily, /Visualese JetBrains Mono/i);
    assert.ok(Math.abs(state.toastLeft - 20) <= 1);
    assert.ok(Math.abs(state.toastBottomGap - 20) <= 1);
    assert.equal(state.toastTransform, "none");
    assert.equal(state.toastReadyDotCount, 1);
    assert.equal(state.toastReadyDotColor, "rgb(34, 197, 94)");
    assert.equal(state.debugBackground, "");
    assert.equal(state.debugConsoleCount, 0);
    assert.equal(state.diagnostics.pageTheme, "light");
    assert.equal(state.diagnostics.extensionTheme, "dark");
    assert.match(state.debugText, /theme\.detected/);
  });

  await test("browser: a dark website produces light Visualese surfaces", async () => {
    await navigate(browserRun, "dark-theme");
    const state = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.extensionTheme === "light" ? value : null;
    });

    assert.equal(state.pageTheme, "dark");
    assert.equal(state.extensionTheme, "light");
    assert.equal(state.panelBackground, "rgb(255, 255, 255)");
    assert.equal(state.panelColor, "rgb(23, 23, 23)");
    assert.equal(state.headingColor, "rgb(23, 23, 23)");
    assert.equal(
      state.supportingTextColor,
      "rgb(163, 163, 163)"
    );
    assert.equal(state.subtitleFontSize, "11px");
    assert.equal(state.subtitleColor, "rgb(163, 163, 163)");
    assert.match(state.subtitleFontFamily, /Playwrite NO/i);
    assert.equal(state.hoverLabelBackground, "rgb(255, 255, 255)");
    assert.equal(state.toastBackground, "rgb(255, 255, 255)");
    assert.equal(state.toastColor, "rgba(23, 23, 23, 0.8)");
    assert.equal(state.toastActivation, "true");
    assert.equal(state.debugBackground, "");
    assert.equal(state.debugConsoleCount, 0);
  });

  await test("browser: transparent pages use explicit theme fallback", async () => {
    await navigate(browserRun, "transparent-dark-theme");
    const state = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.extensionTheme === "light" ? value : null;
    });

    assert.equal(state.pageTheme, "dark");
    assert.equal(state.extensionTheme, "light");
    assert.match(state.diagnostics.themeSource, /theme-attribute/);
  });

  await test("browser: website theme changes update UI without restarting models", async () => {
    await navigate(browserRun, "success");
    const initial = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.extensionTheme === "dark" &&
        value.test.createCalls === 1
        ? value
        : null;
    });

    await browserRun.client.evaluate(`
      (() => {
        document.body.style.backgroundColor = "#111111";
        document.body.style.color = "#f5f5f5";
        document.body.dataset.theme = "dark";
      })()
    `);
    const changed = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.extensionTheme === "light" ? value : null;
    });

    assert.equal(changed.pageTheme, "dark");
    assert.equal(changed.test.createCalls, initial.test.createCalls);
    assert.equal(changed.test.promptCalls, initial.test.promptCalls);
    assert.equal(changed.toastDisplay, "flex");
    assert.equal(changed.toastBackground, "rgb(255, 255, 255)");
    assert.equal(changed.toastColor, "rgba(23, 23, 23, 0.8)");
    assert.match(changed.debugText, /theme\.changed/);
  });

  await test("browser: hover highlights only and does not analyze", async () => {
    await navigate(browserRun, "success");
    await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.createCalls === 1 ? value : null;
    });
    await new Promise((resolveWait) => setTimeout(resolveWait, 2_750));
    const persistentToast = await shadowState(browserRun.client);
    assert.equal(
      persistentToast.toastText,
      "Visualese is on. Hover & click to describe."
    );
    assert.equal(persistentToast.toastDisplay, "flex");
    assert.equal(
      persistentToast.toastColor,
      "rgba(255, 255, 255, 0.8)"
    );
    assert.equal(persistentToast.toastActivation, "true");
    await dispatch(browserRun.client, "image-a", "pointermove");
    const state = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.outlineDisplay === "block" ? value : null;
    });

    assert.equal(state.hoverLabel, "Click to describe");
    assert.equal(state.hoverLabelDisplay, "block");
    assert.equal(state.hoverLabelColor, "rgba(255, 255, 255, 0.8)");
    assert.equal(state.hoverLabelTextTransform, "uppercase");
    assert.match(
      state.hoverLabelFontFamily,
      /Visualese JetBrains Mono/i
    );
    assert.equal(state.hoverLabelFontSize, "10px");
    assert.ok(Math.abs(state.hoverLabelLeft - state.outlineLeft) <= 1.1);
    assert.ok(state.outlineTop - state.hoverLabelBottom >= 4);
    assert.ok(state.outlineTop - state.hoverLabelBottom <= 8);
    assert.equal(state.test.imagePrepareCalls, 0);
    assert.equal(state.test.promptCalls, 0);
    assert.equal(state.test.createCalls, 1);
    assert.equal(state.test.cloneCalls, 0);
    assert.match(state.debugText, /content\.loaded/);
    assert.match(state.debugText, /extension\.activated/);
    assert.match(state.debugText, /hover\.visual-detected/);
  });

  await test("browser: selecting a visual hides its hover prompt", async () => {
    await navigate(browserRun, "success");
    await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.createCalls === 1 ? value : null;
    });

    await dispatch(browserRun.client, "image-a", "pointermove");
    await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.hoverLabelDisplay === "block" ? value : null;
    });

    await dispatch(browserRun.client, "image-a", "click");
    const selected = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.panelDisplay === "block" &&
        value.hoverLabelDisplay === "none" &&
        value.selectedOutlineDisplay === "block"
        ? value
        : null;
    });
    assert.equal(selected.hoverLabelDisplay, "none");
    assert.equal(selected.selectedOutlineDisplay, "block");
    assert.equal(selected.toastDisplay, "none");
    assert.equal(selected.toastActivation, "false");

    await dispatch(browserRun.client, "image-a", "pointermove");
    const stillHidden = await shadowState(browserRun.client);
    assert.equal(stillHidden.hoverLabelDisplay, "none");

    await dispatch(browserRun.client, "image-b", "pointermove");
    const nextVisual = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.hoverLabelDisplay === "block" ? value : null;
    });
    assert.equal(nextVisual.hoverLabel, "Click to describe");
    assert.equal(nextVisual.selectedOutlineDisplay, "block");
  });

  await test("browser: the first popup opens to the right of the selected image", async () => {
    await navigate(browserRun, "success");
    await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.createCalls === 1 ? value : null;
    });
    await browserRun.client.evaluate(`
      Object.assign(document.getElementById("image-a").style, {
        position: "fixed",
        left: "40px",
        top: "120px",
        width: "160px",
        height: "120px"
      })
    `);

    await dispatch(browserRun.client, "image-a", "click");
    const state = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.panelDisplay === "block" &&
        value.panelVisibility === "visible"
        ? value
        : null;
    });

    assert.ok(state.panelLeft > 12);
    assert.ok(Math.abs(state.panelLeft - state.imageARight - 12) <= 1.1);
  });

  await test("browser: first-use model and API key setup stays inline until descriptors succeed", async () => {
    await navigate(browserRun, "cloud-first-run");
    await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.keyStatusCalls === 1 ? value : null;
    });

    await dispatch(browserRun.client, "image-a", "click");
    const setupState = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.firstRunSetupCount === 1 ? value : null;
    });
    assert.equal(setupState.settingsViewOpen, "false");
    assert.deepEqual(setupState.firstRunModelStates, {
      openai: true,
      gemini: false
    });
    assert.deepEqual(setupState.firstRunVisibleKeyProviders, ["openai"]);
    assert.deepEqual(setupState.firstRunVisibleKeyPlaceholders, ["sk-..."]);
    assert.equal(setupState.firstRunSaveButtonCount, 1);
    assert.equal(setupState.firstRunPassphraseCount, 1);
    assert.deepEqual(setupState.firstRunPassphrasePlaceholders, [
      "At least 8 characters"
    ]);
    assert.doesNotMatch(
      setupState.panelBodyText,
      /Open settings to add an API key/i
    );

    await browserRun.client.evaluate(`
      (() => {
        const root = document
          .getElementById("eyeword-session-root")
          .shadowRoot;
        root.querySelector(
          '[data-eyeword-onboarding-model="gemini"]'
        ).click();
        root.querySelector(
          '[data-eyeword-onboarding-key="gemini"]'
        ).value = "first-run-gemini-key";
        root.querySelector(
          "[data-eyeword-onboarding-passphrase]"
        ).value = "first-run-passphrase";
        root.querySelector(
          "[data-eyeword-save-first-run-key]"
        ).click();
        return true;
      })()
    `);

    const completedState = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.keySaveCalls === 1 &&
        value.test.geminiCalls === 1 &&
        value.firstRunSetupCount === 0 &&
        /planar object staging/i.test(value.geminiText)
        ? value
        : null;
    });
    assert.equal(completedState.test.openaiCalls, 0);
    assert.equal(completedState.settingsViewOpen, "false");
    assert.equal(completedState.providerChipCount, 8);

    await browserRun.client.evaluate(`
      document
        .getElementById("eyeword-session-root")
        .shadowRoot
        .querySelector(".settings-toggle")
        .click()
    `);
    const settingsState = await shadowState(browserRun.client);
    assert.deepEqual(settingsState.visibleApiKeyProviders, ["gemini"]);
    assert.equal(settingsState.firstRunSetupCount, 0);
  });

  await test("browser: encrypted keys unlock inline once per Chrome session", async () => {
    await navigate(browserRun, "cloud-locked");
    await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.keyStatusCalls === 1 ? value : null;
    });

    await dispatch(browserRun.client, "image-a", "click");
    const locked = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.firstRunUnlockButtonCount === 1 ? value : null;
    });
    assert.equal(locked.diagnostics.apiKeysLocked, true);
    assert.equal(locked.diagnostics.apiKeysNeedMigration, false);
    assert.equal(locked.firstRunPassphraseCount, 1);
    assert.deepEqual(locked.firstRunPassphrasePlaceholders, [
      "Enter passphrase to unlock"
    ]);
    assert.equal(locked.forgetKeysButtonCount, 1);
    assert.equal(locked.test.cloudCalls, 0);
    assert.match(locked.panelBodyText, /never stores the passphrase/i);

    await browserRun.client.evaluate(`
      (() => {
        const root = document
          .getElementById("eyeword-session-root")
          .shadowRoot;
        root.querySelector(
          "[data-eyeword-onboarding-passphrase]"
        ).value = "wrong-passphrase";
        root.querySelector(
          "[data-eyeword-unlock-first-run-keys]"
        ).click();
        return true;
      })()
    `);
    const rejected = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.keyUnlockCalls === 1 &&
        /Passphrase is incorrect/i.test(value.panelBodyText)
        ? value
        : null;
    });
    assert.equal(rejected.test.cloudCalls, 0);

    await browserRun.client.evaluate(`
      (() => {
        const root = document
          .getElementById("eyeword-session-root")
          .shadowRoot;
        root.querySelector(
          "[data-eyeword-onboarding-passphrase]"
        ).value = "test-passphrase";
        root.querySelector(
          "[data-eyeword-unlock-first-run-keys]"
        ).click();
        return true;
      })()
    `);
    const unlocked = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.keyUnlockCalls === 2 &&
        value.test.openaiCalls === 1 &&
        value.firstRunSetupCount === 0
        ? value
        : null;
    });
    assert.equal(unlocked.diagnostics.apiKeysLocked, false);
    assert.match(unlocked.openaiText, /asymmetric visual weighting/i);
  });

  await test("browser: a paused video frame is analyzed while a playing video is ignored", async () => {
    await navigate(browserRun, "video-frame-fallback");
    await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.createCalls === 1 ? value : null;
    });

    await dispatch(
      browserRun.client,
      "video-paused-overlay",
      "pointermove"
    );
    const hoverState = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.outlineDisplay === "block" ? value : null;
    });
    assert.equal(hoverState.hoverLabel, "Click to describe paused frame");
    assert.ok(
      Math.abs(hoverState.outlineLeft - (hoverState.pausedVideoLeft - 7)) <=
        1.1
    );
    assert.ok(
      Math.abs(hoverState.outlineTop - (hoverState.pausedVideoTop - 7)) <=
        1.1
    );
    assert.ok(
      Math.abs(
        hoverState.outlineWidth - (hoverState.pausedVideoWidth + 14)
      ) <= 1.1
    );
    assert.ok(
      Math.abs(
        hoverState.outlineHeight - (hoverState.pausedVideoHeight + 14)
      ) <= 1.1
    );

    await dispatch(browserRun.client, "video-paused-overlay", "click");
    const pausedState = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.fastPromptCalls === 1 &&
        value.test.videoFramePrepareCalls === 1 &&
        /hard-edged figure-ground separation/i.test(value.panelText)
        ? value
        : null;
    });
    assert.equal(pausedState.test.imagePrepareCalls, 0);
    assert.equal(pausedState.test.receivedBlob, true);
    assert.equal(pausedState.hostVisibility, "initial");
    assert.equal(pausedState.selectedOutlineDisplay, "block");
    assert.ok(
      Math.abs(
        pausedState.selectedOutlineLeft -
          (pausedState.pausedVideoLeft - 7)
      ) <= 1.1
    );
    assert.ok(
      Math.abs(
        pausedState.selectedOutlineTop -
          (pausedState.pausedVideoTop - 7)
      ) <= 1.1
    );
    assert.ok(
      Math.abs(
        pausedState.selectedOutlineWidth -
          (pausedState.pausedVideoWidth + 14)
      ) <= 1.1
    );
    assert.ok(
      Math.abs(
        pausedState.selectedOutlineHeight -
          (pausedState.pausedVideoHeight + 14)
      ) <= 1.1
    );
    assert.match(
      pausedState.debugText,
      /video\.paused-frame\.canvas-fallback/
    );
    assert.match(pausedState.debugText, /video\.paused-frame\.complete/);

    const promptCallsBeforePlayingClick = pausedState.test.promptCalls;
    await dispatch(browserRun.client, "video-playing", "pointermove");
    const playingHoverState = await shadowState(browserRun.client);
    assert.equal(playingHoverState.outlineDisplay, "none");
    await dispatch(browserRun.client, "video-playing", "click");
    const playingClickState = await shadowState(browserRun.client);
    assert.equal(
      playingClickState.test.promptCalls,
      promptCallsBeforePlayingClick
    );
    assert.equal(playingClickState.test.videoFramePrepareCalls, 1);
  });

  await test("browser: clicking a GIF freezes and analyzes its visible frame", async () => {
    await navigate(browserRun, "gif-frame-fallback");
    await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.createCalls === 1 ? value : null;
    });

    await dispatch(browserRun.client, "image-gif", "pointermove");
    const hoverState = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.outlineDisplay === "block" ? value : null;
    });
    assert.equal(hoverState.hoverLabel, "Click to pause and describe GIF");

    await browserRun.client.evaluate(`
      (() => {
        const root = document
          .getElementById("eyeword-session-root")
          .shadowRoot;
        root.querySelector(".settings-toggle").click();
        root.querySelector(
          '[data-eyeword-model-output="openai"]'
        ).click();
        root.querySelector('[data-eyeword-key="openai"]').value =
          "gif-openai-key";
        root.querySelector("[data-eyeword-passphrase]").value =
          "gif-test-passphrase";
        root.querySelector("[data-eyeword-save-keys]").click();
        return true;
      })()
    `);
    await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.keySaveCalls === 1 &&
        value.settingsExpanded === "false"
        ? value
        : null;
    });

    await dispatch(browserRun.client, "image-gif", "click");
    const gifState = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.gifFramePrepareCalls === 1 &&
        value.test.openaiCalls === 1 &&
        /asymmetric visual weighting/i.test(value.panelText)
        ? value
        : null;
    });
    assert.equal(gifState.test.fastPromptCalls, 0);
    assert.equal(gifState.test.imagePrepareCalls, 0);
    assert.equal(gifState.test.videoFramePrepareCalls, 0);
    assert.equal(gifState.test.cloudReceivedJpeg, true);
    assert.equal(gifState.gifFreezeDisplay, "block");
    assert.match(gifState.debugText, /gif\.paused-frame\.canvas-fallback/);
    assert.match(gifState.debugText, /gif\.paused-frame\.complete/);
    assert.match(gifState.debugText, /"visualType":"paused-gif"/);

    await dispatch(browserRun.client, "image-a", "click");
    const resumedState = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.openaiCalls === 2 &&
        value.test.imagePrepareCalls === 1
        ? value
        : null;
    });
    assert.equal(resumedState.gifFreezeDisplay, "none");
    assert.match(resumedState.debugText, /gif\.resumed/);
  });

  await test("browser: a newly loaded build removes stale injected UI", async () => {
    await navigate(browserRun, "stale-ui");
    const state = await shadowState(browserRun.client);

    assert.equal(state.test.staleDeactivated, 1);
    assert.equal(state.rootCount, 1);
    assert.equal(state.pageStyleCount, 1);
    assert.equal(state.hostVersion, "1.0.1");
    assert.match(state.panelText, /Visualese/i);
    assert.match(state.panelText, /The language of visuals/i);
    assert.equal(state.subtitleFontSize, "11px");
    assert.match(state.subtitleFontFamily, /Playwrite NO/i);
    assert.doesNotMatch(state.panelText, /Visual analysis|v0\.6\.2/i);
    assert.equal(/bookmark/i.test(state.panelText), false);
  });

  await test("browser: a stale service worker shows a reload instruction instead of a generic key error", async () => {
    await navigate(browserRun, "stale-runtime");
    await dispatch(browserRun.client, "image-a", "click");
    const state = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return /older service worker/i.test(value.panelText)
        ? value
        : null;
    });

    assert.match(state.panelText, /chrome:\/\/extensions/i);
    assert.match(state.panelText, /click Reload on Visualese/i);
    assert.equal(state.test.keyStatusCalls, 0);
  });

  await test("browser: selection reuses the warm model and renders a fast result", async () => {
    await navigate(browserRun, "success");
    await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.createCalls === 1 ? value : null;
    });
    await dispatch(browserRun.client, "image-a", "click");
    const state = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.fastPromptCalls === 1 &&
        value.panelText.includes("hard-edged figure-ground separation") &&
        value.interLoaded &&
        value.jetBrainsMonoLoaded
        ? value
        : null;
    });

    assert.equal(state.test.imagePrepareCalls, 1);
    assert.equal(state.test.promptCalls, 1);
    assert.equal(state.test.fastPromptCalls, 1);
    assert.equal(state.test.detailPromptCalls, 0);
    assert.equal(state.test.createCalls, 1);
    assert.equal(state.test.cloneCalls, 1);
    assert.equal(state.test.receivedBlob, true);
    assert.equal(
      Math.max(
        state.test.receivedImageWidth,
        state.test.receivedImageHeight
      ),
      768
    );
    assert.equal(state.panelDisplay, "block");
    assert.equal(state.outlineDisplay, "none");
    assert.equal(state.selectedOutlineDisplay, "block");
    assert.ok(
      Math.abs(state.selectedOutlineLeft - (state.imageALeft - 5)) <= 1.1
    );
    assert.ok(
      Math.abs(state.selectedOutlineTop - (state.imageATop - 5)) <= 1.1
    );
    assert.ok(
      Math.abs(state.selectedOutlineWidth - (state.imageAWidth + 10)) <= 1.1
    );
    assert.ok(
      Math.abs(state.selectedOutlineHeight - (state.imageAHeight + 10)) <= 1.1
    );
    assert.equal(state.settingsExpanded, "false");
    assert.equal(state.settingsViewOpen, "false");
    assert.equal(state.settingsLabel, "Open settings");
    assert.doesNotMatch(state.panelBodyText, /Cloud model keys|Custom prompt/i);
    assert.equal(state.previewCount, 1);
    assert.equal(state.thumbnailCount, 1);
    assert.ok(Math.abs(state.previewWidth - state.previewImageWidth) <= 2.1);
    assert.ok(Math.abs(state.previewImageLeft - state.previewLeft) <= 1.1);
    assert.equal(state.previewImageObjectFit, "contain");
    assert.ok(state.previewImageWidth > 0);
    assert.ok(state.previewImageHeight > 0);
    assert.ok(state.previewImageHeight <= 140.1);
    assert.ok(
      Math.abs(
        state.previewImageWidth / state.previewImageHeight -
          state.previewImageNaturalWidth / state.previewImageNaturalHeight
      ) < 0.01
    );
    assert.ok(state.previewBottom <= state.localCardTop);
    assert.equal(state.providerNameCount, 0);
    assert.equal(state.providerInfoCount, 1);
    assert.deepEqual(state.providerInfoLabels, [
      "Model: Chrome Prompt API · local"
    ]);
    assert.deepEqual(state.providerTooltipOpacities, ["0"]);
    assert.deepEqual(state.providerCardBorderWidths, ["0px"]);
    assert.equal(state.dividerCount, 1);
    assert.equal(state.dividerHeight, 1);
    assert.equal(state.modelDividerCount, 0);
    assert.deepEqual(state.modelDividerHeights, []);
    assert.match(state.panelFontFamily, /Eyeword Inter/i);
    assert.equal(state.extensionTheme, "dark");
    assert.equal(state.panelBackground, "rgb(10, 10, 10)");
    assert.equal(state.chipBackground, "rgb(38, 38, 38)");
    assert.equal(state.chipColor, "rgba(250, 250, 250, 0.8)");
    assert.equal(state.chipFontSize, "11px");
    assert.match(state.chipFontFamily, /Visualese JetBrains Mono/i);
    assert.equal(state.chipTextTransform, "uppercase");
    assert.equal(state.chipFontWeight, "200");
    assert.equal(
      state.chipRawTexts.includes("hard-edged figure-ground separation"),
      true
    );
    assert.equal(
      state.chipRawTexts.includes("HARD-EDGED FIGURE-GROUND SEPARATION"),
      false
    );
    assert.match(state.panelText, /hard-edged figure-ground separation/i);
    assert.match(state.panelText, /warm-cool opponent palette/i);
    assert.doesNotMatch(
      state.panelText,
      /\b(minimalist|abstract|modern|beautiful|creative)\b/i
    );
    assert.equal(state.chipCount, 8);
    assert.equal(state.colorPaletteCount, 1);
    assert.equal(state.colorPaletteBorderTopWidth, "0px");
    assert.equal(state.colorPalettePaddingTop, "0px");
    assert.equal(state.colorPaletteMarginTop, "6px");
    assert.equal(state.colorPaletteTitleCount, 0);
    assert.equal(state.localColorCount, 3);
    assert.equal(state.colorItemFontSize, state.chipFontSize);
    assert.equal(state.colorItemFontWeight, state.chipFontWeight);
    assert.equal(state.colorItemFontFamily, state.chipFontFamily);
    assert.equal(state.colorItemBackground, state.chipBackground);
    assert.equal(state.colorItemBorderRadius, state.chipBorderRadius);
    assert.deepEqual(state.colorNames, [
      "Terracotta",
      "Slate blue",
      "Warm parchment"
    ]);
    assert.equal(
      state.colorNameFontFamilies.every((family) =>
        /Visualese JetBrains Mono/i.test(family)
      ),
      true
    );
    assert.deepEqual(state.colorSwatchColors, [
      "rgb(197, 104, 69)",
      "rgb(64, 95, 105)",
      "rgb(232, 216, 196)"
    ]);
    assert.deepEqual(state.colorSwatchLabels, [
      "Terracotta, #C56845",
      "Slate blue, #405F69",
      "Warm parchment, #E8D8C4"
    ]);
    assert.deepEqual(state.colorSwatchWidths, ["15px", "15px", "15px"]);
    assert.deepEqual(state.colorSwatchHeights, ["15px", "15px", "15px"]);
    assert.deepEqual(state.colorSwatchBoxShadows, [
      "rgba(255, 255, 255, 0.05) 0px 0px 0px 1px",
      "rgba(255, 255, 255, 0.05) 0px 0px 0px 1px",
      "rgba(255, 255, 255, 0.05) 0px 0px 0px 1px"
    ]);
    assert.deepEqual(state.colorItemChildOrders, [
      "color-swatch,color-name",
      "color-swatch,color-name",
      "color-swatch,color-name"
    ]);
    assert.doesNotMatch(
      state.panelText,
      /Technical breakdown|Compare models|Each model receives/i
    );
    assert.equal(state.debugStage, "Eyeword · Complete");
    assert.match(state.debugText, /image\.full-source\.start/);
    assert.match(state.debugText, /image\.full-source\.complete/);
    assert.match(state.debugText, /model\.clone-complete/);
    assert.match(state.debugText, /model\.prompt-start/);
    assert.match(state.debugText, /analysis\.rendered/);
    assert.equal(state.diagnostics.version, "1.0.1");
    assert.equal(
      state.diagnostics.descriptorProfile,
      "professional-visual-analysis-v2"
    );
    assert.equal(state.diagnostics.currentStage, "Complete");
    assert.ok(state.diagnostics.entries.length >= 10);
    assert.equal(/bookmark/i.test(state.panelText), false);
    assert.equal(state.bookmarkClasses, 0);

    const infoButtonPoint = await browserRun.client.evaluate(`
      (() => {
        const rect = document
          .getElementById("eyeword-session-root")
          .shadowRoot
          .querySelector(".provider-info")
          .getBoundingClientRect();
        return {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2
        };
      })()
    `);
    await browserRun.client.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: infoButtonPoint.x,
      y: infoButtonPoint.y
    });
    const tooltipState = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.providerTooltipOpacities[0] === "1"
        ? value
        : null;
    });
    assert.equal(tooltipState.providerTooltipOpacities[0], "1");
  });

  await test("browser: scrolling never moves the panel and only its header can drag it", async () => {
    await navigate(browserRun, "success");
    await dispatch(browserRun.client, "image-a", "click");
    const initial = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.fastPromptCalls === 1 &&
        value.panelDisplay === "block"
        ? value
        : null;
    });
    assert.equal(initial.panelHeaderCursor, "grab");

    await browserRun.client.evaluate(`
      new Promise((resolve) => {
        document.body.style.minHeight = "3000px";
        window.scrollTo(0, 900);
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      })
    `);
    const afterScroll = await shadowState(browserRun.client);
    assert.ok(Math.abs(afterScroll.panelLeft - initial.panelLeft) < 1);
    assert.ok(Math.abs(afterScroll.panelTop - initial.panelTop) < 1);

    const header = await browserRun.client.evaluate(`
      (() => {
        const rect = document
          .getElementById("eyeword-session-root")
          .shadowRoot
          .querySelector(".panel-header")
          .getBoundingClientRect();
        return {
          x: rect.left + Math.min(120, rect.width / 2),
          y: rect.top + rect.height / 2
        };
      })()
    `);
    await browserRun.client.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: header.x,
      y: header.y
    });
    await browserRun.client.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: header.x,
      y: header.y,
      button: "left",
      buttons: 1,
      clickCount: 1
    });
    await browserRun.client.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: header.x - 100,
      y: header.y + 80,
      button: "left",
      buttons: 1
    });
    await browserRun.client.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: header.x - 100,
      y: header.y + 80,
      button: "left",
      buttons: 0,
      clickCount: 1
    });

    const afterDrag = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return /panel\.drag-complete/.test(value.debugText)
        ? value
        : null;
    });
    assert.equal(afterDrag.panelDragging, "false");
    assert.equal(afterDrag.extensionTheme, initial.extensionTheme);
    assert.ok(
      Math.abs(afterDrag.panelLeft - afterScroll.panelLeft) > 40 ||
        Math.abs(afterDrag.panelTop - afterScroll.panelTop) > 40,
      `Panel did not move enough: before=(${afterScroll.panelLeft}, ${afterScroll.panelTop}) after=(${afterDrag.panelLeft}, ${afterDrag.panelTop})`
    );

    await browserRun.client.evaluate(`
      new Promise((resolve) => {
        window.scrollTo(0, 1400);
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      })
    `);
    const afterSecondScroll = await shadowState(browserRun.client);
    assert.ok(
      Math.abs(afterSecondScroll.panelLeft - afterDrag.panelLeft) < 1
    );
    assert.ok(
      Math.abs(afterSecondScroll.panelTop - afterDrag.panelTop) < 1
    );
  });

  await test("browser: the settings icon opens settings and the title returns to the main view", async () => {
    await browserRun.client.evaluate(`
      document
        .getElementById("eyeword-session-root")
        .shadowRoot
        .querySelector(".settings-toggle")
        .click()
    `);
    const openState = await shadowState(browserRun.client);
    assert.equal(openState.settingsExpanded, "true");
    assert.equal(openState.settingsViewOpen, "true");
    assert.equal(openState.settingsLabel, "Close settings");
    assert.equal(openState.headerActionsGap, "2px");
    assert.ok(Math.abs(openState.headerButtonGap - 2) < 0.1);
    assert.ok(
      Math.abs(
        openState.headerActionTopInset -
          openState.headerActionRightInset
      ) < 0.1
    );
    assert.equal(openState.panelBodyDisplay, "none");
    assert.equal(openState.customPromptColor, "rgba(255, 255, 255, 0.8)");
    assert.deepEqual(openState.saveButtonStyles, {
      height: "32px",
      fontSize: "12px",
      paddingLeft: "12px",
      paddingRight: "12px"
    });
    assert.equal(openState.settingsFooterBorderTopWidth, "0px");
    assert.match(openState.settingsViewText, /Custom prompt/i);
    assert.match(openState.settingsViewText, /^Model\b/);
    assert.deepEqual(openState.settingsHeadingTexts, [
      "Model",
      "Custom prompt"
    ]);
    assert.deepEqual(openState.settingsHeadingTextTransforms, [
      "uppercase",
      "uppercase"
    ]);
    assert.equal(
      openState.primarySettingsHeadingFontSizes.every(
        (fontSize) => fontSize === "10px"
      ),
      true
    );
    assert.equal(
      openState.settingsHeadingFontFamilies.every((family) =>
        /Visualese JetBrains Mono/i.test(family)
      ),
      true
    );
    assert.deepEqual(openState.visibleApiKeyProviders, []);
    assert.equal(openState.passphraseInputCount, 0);
    assert.deepEqual(openState.cloudDisclosureTexts, []);
    assert.deepEqual(openState.modelOutputStates, {
      openai: false,
      gemini: false
    });
    assert.deepEqual(openState.modelToggleInputTypes, [
      "radio",
      "radio"
    ]);
    assert.doesNotMatch(openState.settingsViewText, /Model outputs/i);
    assert.doesNotMatch(
      openState.settingsViewText,
      /\bSettings\b|Choose models and configure their access|None configured|OpenAI ✓|Gemini ✓/i
    );
    assert.equal(openState.modelToggleGroupRole, "group");
    assert.equal(openState.modelToggleGroupSlot, "toggle-group");
    assert.equal(openState.modelToggleGroupBorderWidth, "1px");
    assert.ok(
      openState.modelToggleGroupWidth <= 220,
      `Model selector is too wide: ${openState.modelToggleGroupWidth}px`
    );
    assert.deepEqual(openState.modelToggleItemLabels, [
      "GPT",
      "Gemini"
    ]);
    assert.deepEqual(openState.modelToggleItemSlots, [
      "toggle-group-item",
      "toggle-group-item"
    ]);
    assert.equal(openState.modelToggleItemRects.length, 2);
    assert.equal(
      openState.modelToggleItemRects[0].top,
      openState.modelToggleItemRects[1].top
    );
    assert.ok(
      openState.modelToggleItemRects[0].right <
        openState.modelToggleItemRects[1].left
    );
    assert.ok(
      Math.abs(
        openState.modelToggleItemRects[0].right -
          openState.modelToggleItemRects[0].left -
          (openState.modelToggleItemRects[1].right -
            openState.modelToggleItemRects[1].left)
      ) < 0.1
    );
    assert.equal(openState.titleTagName, "BUTTON");
    assert.equal(openState.titleAriaLabel, "Back to main view");

    const saveCallsBefore = openState.test.modelOutputSaveCalls;
    await browserRun.client.evaluate(`
      document
        .getElementById("eyeword-session-root")
        .shadowRoot
        .querySelector('[data-eyeword-model-output="openai"]')
        .click()
    `);
    const openaiState = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.modelOutputSaveCalls === saveCallsBefore + 1
        ? value
        : null;
    });
    assert.deepEqual(openaiState.modelOutputStates, {
      openai: true,
      gemini: false
    });
    assert.deepEqual(openaiState.visibleApiKeyProviders, ["openai"]);
    assert.deepEqual(openaiState.visibleApiKeyPlaceholders, ["sk-..."]);
    assert.equal(openaiState.cloudDisclosureTexts.length, 1);
    assert.match(openaiState.cloudDisclosureTexts[0], /sent directly to OpenAI/i);
    assert.match(openaiState.cloudDisclosureTexts[0], /does not retain them/i);
    assert.deepEqual(openaiState.settingsHeadingTexts, [
      "Model",
      "OpenAI API key",
      "Passphrase",
      "Custom prompt"
    ]);
    assert.equal(openaiState.passphraseInputCount, 1);
    assert.deepEqual(openaiState.passphraseInputTypes, ["password"]);
    assert.equal(
      openaiState.primarySettingsHeadingFontSizes.every(
        (fontSize) => fontSize === "10px"
      ),
      true
    );
    assert.equal(
      openaiState.settingsHeadingFontFamilies.every((family) =>
        /Visualese JetBrains Mono/i.test(family)
      ),
      true
    );

    await browserRun.client.evaluate(`
      document
        .getElementById("eyeword-session-root")
        .shadowRoot
        .querySelector('[data-eyeword-model-output="gemini"]')
        .click()
    `);
    const geminiState = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.modelOutputSaveCalls === saveCallsBefore + 2
        ? value
        : null;
    });
    assert.deepEqual(geminiState.modelOutputStates, {
      openai: false,
      gemini: true
    });
    assert.deepEqual(geminiState.visibleApiKeyProviders, ["gemini"]);
    assert.deepEqual(geminiState.visibleApiKeyPlaceholders, ["Paste API key"]);
    assert.equal(geminiState.cloudDisclosureTexts.length, 1);
    assert.match(geminiState.cloudDisclosureTexts[0], /sent directly to Google/i);
    assert.match(geminiState.cloudDisclosureTexts[0], /does not retain them/i);
    assert.deepEqual(geminiState.settingsHeadingTexts, [
      "Model",
      "Gemini API key",
      "Passphrase",
      "Custom prompt"
    ]);
    assert.equal(geminiState.passphraseInputCount, 1);
    assert.deepEqual(geminiState.passphraseInputTypes, ["password"]);
    assert.equal(
      geminiState.settingsHeadingFontFamilies.every((family) =>
        /Visualese JetBrains Mono/i.test(family)
      ),
      true
    );

    await browserRun.client.evaluate(`
      document
        .getElementById("eyeword-session-root")
        .shadowRoot
        .querySelector(".name")
        .click()
    `);
    const closedState = await shadowState(browserRun.client);
    assert.equal(closedState.settingsExpanded, "false");
    assert.equal(closedState.settingsViewOpen, "false");
    assert.equal(closedState.settingsLabel, "Open settings");
    assert.equal(closedState.panelBodyDisplay, "block");
    assert.equal(closedState.firstRunSetupCount, 1);
    assert.deepEqual(closedState.firstRunModelStates, {
      openai: false,
      gemini: true
    });
    assert.deepEqual(closedState.firstRunVisibleKeyProviders, ["gemini"]);
    assert.match(closedState.debugText, /settings\.closed-from-title/);
  });

  await test("browser: typing in the custom prompt cannot trigger page shortcuts", async () => {
    const beforeShortcutCalls = await browserRun.client.evaluate(
      "globalThis.__eyewordTest.pageShortcutCalls"
    );
    await browserRun.client.evaluate(`
      (() => {
        const root = document
          .getElementById("eyeword-session-root")
          .shadowRoot;
        root.querySelector(".settings-toggle").click();
        const promptInput = root.querySelector(
          "[data-eyeword-custom-prompt]"
        );
        promptInput.value = "";
        promptInput.focus();
        return root.activeElement === promptInput;
      })()
    `);
    await browserRun.client.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "n",
      code: "KeyN",
      text: "n",
      unmodifiedText: "n",
      windowsVirtualKeyCode: 78,
      nativeVirtualKeyCode: 78
    });
    await browserRun.client.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "n",
      code: "KeyN",
      windowsVirtualKeyCode: 78,
      nativeVirtualKeyCode: 78
    });

    const typingState = await shadowState(browserRun.client);
    assert.equal(typingState.customPromptValue, "n");
    assert.equal(
      typingState.test.pageShortcutCalls,
      beforeShortcutCalls
    );
    assert.equal(
      typingState.test.pageKeydownKeys.includes("n"),
      false
    );

    await browserRun.client.evaluate(`
      document
        .getElementById("eyeword-session-root")
        .shadowRoot
        .querySelector(".settings-toggle")
        .click()
    `);
  });

  await test("browser: selecting GPT or Gemini renders only the chosen model", async () => {
    await browserRun.client.evaluate(`
      (() => {
        const root = document
          .getElementById("eyeword-session-root")
          .shadowRoot;
        root.querySelector(".settings-toggle").click();
        root.querySelector(
          '[data-eyeword-model-output="openai"]'
        ).click();
        root.querySelector('[data-eyeword-key="openai"]').value =
          "test-openai-session-key";
        root.querySelector("[data-eyeword-passphrase]").value =
          "openai-test-passphrase";
        root.querySelector("[data-eyeword-custom-prompt]").value =
          "Prioritize editorial typography and analog print-process evidence.";
        root.querySelector("[data-eyeword-save-keys]").click();
        return true;
      })()
    `);

    const state = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.openaiCalls === 1 &&
        /asymmetric visual weighting/i.test(value.openaiText)
        ? value
        : null;
    });

    assert.equal(state.test.openaiCalls, 1);
    assert.equal(state.test.geminiCalls, 0);
    assert.equal(state.test.keySaveCalls, 1);
    assert.equal(state.test.cloudReceivedJpeg, true);
    assert.equal(state.test.cloudReceivedSchema, true);
    assert.equal(state.test.cloudReceivedKeyField, false);
    assert.equal(state.test.promptCalls, 1);
    assert.equal(state.test.cloudUserPrompts.at(-1),
      "Prioritize editorial typography and analog print-process evidence."
    );
    assert.equal(
      state.customPromptValue,
      "Prioritize editorial typography and analog print-process evidence."
    );
    assert.equal(state.providerChipCount, 8);
    assert.equal(state.colorPaletteCount, 1);
    assert.equal(state.localColorCount, 0);
    assert.equal(state.openaiColorCount, 3);
    assert.equal(state.geminiColorCount, 0);
    assert.equal(state.colorSwatchLabels.length, 3);
    assert.equal(
      state.colorSwatchLabels.includes("Burnt sienna, #C56845"),
      true
    );
    assert.equal(state.providerChipFontSize, "11px");
    assert.equal(state.providerChipFontWeight, "200");
    assert.match(
      state.providerChipFontFamily,
      /Visualese JetBrains Mono/i
    );
    assert.equal(state.providerChipTextTransform, "uppercase");
    assert.equal(state.modelDividerCount, 0);
    assert.deepEqual(state.modelDividerHeights, []);
    assert.ok(state.panelRectWidth >= 396);
    assert.ok(state.panelRectWidth <= 400);
    assert.ok(state.panelScrollWidth <= state.panelClientWidth);
    assert.equal(state.panelOverflowX, "hidden");
    assert.equal(state.settingsExpanded, "false");
    assert.equal(state.panelBodyDisplay, "block");
    assert.doesNotMatch(
      state.panelText,
      /Fast · reasoning none|Fast · minimal thinking|Completed in \d+ ms/i
    );
    assert.doesNotMatch(
      state.panelText,
      /OpenAI isolates hard-edged chromatic masses|Gemini reads a planar still life/i
    );
    assert.match(state.debugText, /cloud\.openai\.request-start/);
    assert.match(state.debugText, /cloud\.openai\.rendered/);
    assert.match(state.debugText, /analysis\.prompt-prepared/);
    assert.match(
      state.debugText,
      /Prioritize editorial typography and analog print-process evidence/
    );
    assert.doesNotMatch(state.debugText, /test-openai-session-key/);
    assert.doesNotMatch(
      state.panelText,
      /Optional\. Sent verbatim|Settings stay in this Chrome profile|Keys are never exposed/i
    );
    assert.match(state.settingsViewText, /\bSave\b/);
    assert.doesNotMatch(state.settingsViewText, /Save settings/i);

    await browserRun.client.evaluate(`
      (() => {
        const root = document
          .getElementById("eyeword-session-root")
          .shadowRoot;
        root.querySelector(".settings-toggle").click();
        root.querySelector(
          '[data-eyeword-model-output="gemini"]'
        ).click();
        root.querySelector('[data-eyeword-key="gemini"]').value =
          "test-gemini-session-key";
        root.querySelector("[data-eyeword-passphrase]").value =
          "gemini-test-passphrase";
        root.querySelector("[data-eyeword-save-keys]").click();
        return true;
      })()
    `);
    const geminiState = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.geminiCalls === 1 &&
        /planar object staging/i.test(value.geminiText)
        ? value
        : null;
    });
    assert.equal(geminiState.test.openaiCalls, 1);
    assert.equal(geminiState.test.geminiCalls, 1);
    assert.equal(geminiState.test.keySaveCalls, 2);
    assert.equal(geminiState.providerChipCount, 8);
    assert.equal(geminiState.colorPaletteCount, 1);
    assert.equal(geminiState.localColorCount, 0);
    assert.equal(geminiState.openaiColorCount, 0);
    assert.equal(geminiState.geminiColorCount, 3);
    assert.doesNotMatch(geminiState.panelText, /Chrome Prompt API|GPT-5\.6 Sol/i);
    assert.match(geminiState.panelText, /Gemini 3\.6 Flash/i);
    assert.equal(geminiState.modelDividerCount, 0);
    assert.equal(
      geminiState.test.cloudUserPrompts.at(-1),
      "Prioritize editorial typography and analog print-process evidence."
    );
    assert.match(geminiState.debugText, /cloud\.gemini\.request-start/);
    assert.match(geminiState.debugText, /cloud\.gemini\.rendered/);
    assert.doesNotMatch(geminiState.debugText, /test-gemini-session-key/);
  });

  await test("browser: a custom prompt overrides the descriptor count for the selected model", async () => {
    const exactCustomPrompt =
      "Return exactly two descriptors, each containing one or two words.";
    await browserRun.client.evaluate(`
      (() => {
        const root = document
          .getElementById("eyeword-session-root")
          .shadowRoot;
        root.querySelector(".settings-toggle").click();
        root.querySelector("[data-eyeword-custom-prompt]").value =
          ${JSON.stringify(exactCustomPrompt)};
        root.querySelector("[data-eyeword-save-keys]").click();
        return true;
      })()
    `);

    const state = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.geminiCalls >= 2 &&
        value.chipCount === 0 &&
        value.providerChipCount === 2
        ? value
        : null;
    });

    assert.equal(state.test.cloudSchemaRanges.at(-1).min, 1);
    assert.equal(state.test.cloudSchemaRanges.at(-1).max, 20);
    assert.equal(state.test.cloudUserPrompts.at(-1), exactCustomPrompt);
    assert.equal(state.test.cloudSystemPrompts.at(-1), "");
    assert.match(state.panelBodyText, /tonal compression/i);
    assert.match(state.panelBodyText, /edge tension/i);
    assert.match(state.debugText, /"responseMinItems":1/);
    assert.match(state.debugText, /"responseMaxItems":20/);

    if (process.env.EYEWORD_CUSTOM_SCREENSHOT) {
      const screenshot = await browserRun.client.send(
        "Page.captureScreenshot",
        {
          format: "png",
          captureBeyondViewport: false
        }
      );
      await writeFile(
        process.env.EYEWORD_CUSTOM_SCREENSHOT,
        Buffer.from(screenshot.data, "base64")
      );
    }
  });

  await test("browser: a configured key can be cleared without exposing its value", async () => {
    const before = await shadowState(browserRun.client);
    assert.deepEqual(before.keyClearTexts, [""]);
    assert.deepEqual(before.keyClearLabels, ["Clear Gemini API key"]);
    assert.deepEqual(before.keyClearTitles, ["Clear Gemini API key"]);
    assert.deepEqual(before.keyClearIconCounts, [1]);
    assert.deepEqual(before.keyClearIconPaths, [[
      "M3 6h18",
      "M8 6V4h8v2",
      "m19 6-1 14H6L5 6",
      "M10 11v5M14 11v5"
    ]]);
    assert.deepEqual(before.keyClearButtonSizes, [["36px", "36px"]]);

    await browserRun.client.evaluate(`
      document
        .getElementById("eyeword-session-root")
        .shadowRoot
        .querySelector('[data-eyeword-clear-key="gemini"]')
        .click()
    `);
    const state = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.keyClearCalls === 1 ? value : null;
    });
    assert.match(state.geminiText, /Add an API key/i);
    assert.doesNotMatch(state.panelText, /test-gemini-session-key/);
  });

  await test("browser: the selected cloud model shows the diagonal Taking a look sheen", async () => {
    await navigate(browserRun, "slow-cloud");
    await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.createCalls === 1 ? value : null;
    });
    await browserRun.client.evaluate(`
      (() => {
        const root = document
          .getElementById("eyeword-session-root")
          .shadowRoot;
        root.querySelector(".settings-toggle").click();
        root.querySelector(
          '[data-eyeword-model-output="openai"]'
        ).click();
        root.querySelector('[data-eyeword-key="openai"]').value =
          "loading-openai-key";
        root.querySelector("[data-eyeword-passphrase]").value =
          "loading-test-passphrase";
        root.querySelector("[data-eyeword-save-keys]").click();
        return true;
      })()
    `);
    await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.keySaveCalls === 1 &&
        value.settingsExpanded === "false"
        ? value
        : null;
    });

    await dispatch(browserRun.client, "image-a", "click");
    const loading = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.cloudCalls === 1 && value.loadingSheenCount === 1
        ? value
        : null;
    });
    assert.equal(
      loading.panelText.match(/Taking a look\.\.\./g)?.length,
      1
    );
    assert.deepEqual(loading.loadingSheenAnimationNames, ["loading-sheen"]);
    assert.equal(
      loading.loadingSheenBackgroundImages.every((value) =>
        value.includes("linear-gradient")
      ),
      true
    );

    const complete = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.loadingSheenCount === 0 &&
        /asymmetric visual weighting/i.test(value.openaiText)
        ? value
        : null;
    });
    assert.equal(complete.loadingSheenCount, 0);
  });

  await test("browser: selecting another model immediately removes the previous output", async () => {
    await navigate(browserRun, "success");
    await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.createCalls === 1 ? value : null;
    });
    await dispatch(browserRun.client, "image-a", "click");
    const initial = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.fastPromptCalls === 1 ? value : null;
    });
    assert.match(initial.panelText, /Chrome Prompt API/i);
    assert.doesNotMatch(initial.panelText, /GPT-5\.6 Sol|Gemini 3\.6 Flash/i);

    await browserRun.client.evaluate(`
      (() => {
        const root = document
          .getElementById("eyeword-session-root")
          .shadowRoot;
        root.querySelector(".settings-toggle").click();
        root.querySelector(
          '[data-eyeword-model-output="openai"]'
        ).click();
        return true;
      })()
    `);
    const persisted = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.modelOutputSaveCalls === 1 ? value : null;
    });
    assert.deepEqual(persisted.modelOutputStates, {
      openai: true,
      gemini: false
    });
    assert.deepEqual(persisted.visibleApiKeyProviders, ["openai"]);

    await browserRun.client.evaluate(`
      document
        .getElementById("eyeword-session-root")
        .shadowRoot
        .querySelector(".settings-toggle")
        .click()
    `);
    const hidden = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.settingsExpanded === "false" ? value : null;
    });
    assert.doesNotMatch(hidden.panelBodyText, /Chrome Prompt API/i);
    assert.doesNotMatch(
      hidden.panelBodyText,
      /GPT-5\.6 Sol|Gemini 3\.6 Flash|Add an API key/i
    );
    assert.equal(hidden.firstRunSetupCount, 1);
    assert.deepEqual(hidden.firstRunModelStates, {
      openai: true,
      gemini: false
    });
    assert.deepEqual(hidden.firstRunVisibleKeyProviders, ["openai"]);
    assert.equal(hidden.modelDividerCount, 0);
    assert.match(hidden.debugText, /models\.output-saved/);
  });

  await test("browser: model-output switches control requests and visible sections", async () => {
    await navigate(browserRun, "success");
    await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.createCalls === 1 ? value : null;
    });
    await browserRun.client.evaluate(`
      (() => {
        const root = document
          .getElementById("eyeword-session-root")
          .shadowRoot;
        root.querySelector(".settings-toggle").click();
        root.querySelector(
          '[data-eyeword-model-output="openai"]'
        ).click();
        root.querySelector('[data-eyeword-key="openai"]').value =
          "single-model-openai-key";
        root.querySelector("[data-eyeword-passphrase]").value =
          "single-openai-passphrase";
        root.querySelector("[data-eyeword-save-keys]").click();
        return true;
      })()
    `);
    await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.keySaveCalls === 1 &&
        value.settingsExpanded === "false"
        ? value
        : null;
    });

    await dispatch(browserRun.client, "image-a", "click");
    const openaiOnly = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.openaiCalls === 1 &&
        /asymmetric visual weighting/i.test(value.openaiText)
        ? value
        : null;
    });
    assert.equal(openaiOnly.test.promptCalls, 0);
    assert.equal(openaiOnly.test.geminiCalls, 0);
    assert.equal(openaiOnly.test.imagePrepareCalls, 1);
    assert.doesNotMatch(openaiOnly.panelText, /Chrome Prompt API/i);
    assert.doesNotMatch(openaiOnly.panelText, /Gemini 3\.6 Flash/i);
    assert.match(openaiOnly.panelText, /GPT-5\.6 Sol/i);
    assert.equal(openaiOnly.modelDividerCount, 0);

    await browserRun.client.evaluate(`
      (() => {
        const root = document
          .getElementById("eyeword-session-root")
          .shadowRoot;
        root.querySelector(".settings-toggle").click();
        root.querySelector(
          '[data-eyeword-model-output="gemini"]'
        ).click();
        root.querySelector('[data-eyeword-key="gemini"]').value =
          "single-model-gemini-key";
        root.querySelector("[data-eyeword-passphrase]").value =
          "single-gemini-passphrase";
        root.querySelector("[data-eyeword-save-keys]").click();
        return true;
      })()
    `);
    await dispatch(browserRun.client, "image-a", "click");
    const geminiOnly = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.keySaveCalls === 2 &&
        value.test.geminiCalls >= 1 &&
        /planar object staging/i.test(value.panelText)
        ? value
        : null;
    });
    assert.equal(geminiOnly.test.openaiCalls, 1);
    assert.ok(geminiOnly.test.geminiCalls >= 1);
    assert.doesNotMatch(geminiOnly.panelText, /GPT-5\.6 Sol/i);
    assert.match(geminiOnly.panelText, /Gemini 3\.6 Flash/i);
    assert.deepEqual(geminiOnly.modelOutputStates, {
      openai: false,
      gemini: true
    });
    assert.equal(geminiOnly.modelDividerCount, 0);
  });

  await test("browser: slow full-image preparation keeps the loading card visible", async () => {
    await navigate(browserRun, "slow-capture");
    await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.createCalls === 1 ? value : null;
    });
    await dispatch(browserRun.client, "image-a", "click");
    const pending = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.imagePrepareCalls === 1 &&
        value.test.promptCalls === 0 &&
        value.panelVisibility !== "hidden"
        ? value
        : null;
    });

    assert.notEqual(pending.hostVisibility, "hidden");
    assert.equal(pending.panelDisplay, "block");
    assert.notEqual(pending.panelVisibility, "hidden");
    assert.match(pending.panelText, /Reading the image|Preparing/i);
    assert.doesNotMatch(
      pending.panelText,
      /on-device model is inspecting|Cloud comparisons run only/i
    );
    assert.match(pending.debugText, /image\.full-source\.start/);

    const complete = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.fastPromptCalls === 1 &&
        value.panelText.includes("hard-edged figure-ground separation")
        ? value
        : null;
    });
    assert.match(complete.debugText, /image\.full-source\.complete/);
  });

  await test("browser: diagnostics remain internal with no logs panel", async () => {
    const state = await shadowState(browserRun.client);
    assert.equal(state.debugConsoleCount, 0);
    assert.equal(state.debugOpen, "");
    assert.ok(state.diagnostics.entries.length > 0);
  });

  await test("browser: selecting another image replaces the result without caching", async () => {
    await dispatch(browserRun.client, "image-b", "pointermove");
    await dispatch(browserRun.client, "image-b", "click");
    const state = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.fastPromptCalls === 2 &&
        value.panelText.includes("hard-edged figure-ground separation")
        ? value
        : null;
    });

    assert.equal(state.test.imagePrepareCalls, 2);
    assert.equal(state.test.promptCalls, 2);
    assert.equal(state.test.createCalls, 1);
    assert.equal(state.test.cloneCalls, 2);
    assert.equal(state.bookmarkClasses, 0);
  });

  await test("browser: model results appear without the removed interstitial UI", async () => {
    const state = await shadowState(browserRun.client);
    assert.equal(state.test.imagePrepareCalls, 2);
    assert.equal(state.test.fastPromptCalls, 2);
    assert.equal(state.test.detailPromptCalls, 0);
    assert.equal(state.test.createCalls, 1);
    assert.equal(state.test.cloneCalls, 2);
    assert.match(state.panelText, /Chrome Prompt API/i);
    assert.doesNotMatch(state.panelText, /GPT-5\.6 Sol|Gemini 3\.6 Flash/i);
    assert.doesNotMatch(
      state.panelText,
      /Technical breakdown|Optics, color science|Compare models|Each model receives/i
    );
  });

  await test("browser: toolbar-equivalent toggle and Escape cleanly hide the UI", async () => {
    await browserRun.client.evaluate(
      "globalThis.__eyewordSessionVisualDescriber.toggle()"
    );
    assert.equal((await shadowState(browserRun.client)).hostDisplay, "none");

    await browserRun.client.evaluate(
      "globalThis.__eyewordSessionVisualDescriber.toggle()"
    );
    assert.equal((await shadowState(browserRun.client)).hostDisplay, "block");

    await browserRun.client.evaluate(`
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      )
    `);
    assert.equal((await shadowState(browserRun.client)).hostDisplay, "none");
  });

  await test("browser: unsupported Prompt API stays inside the panel", async () => {
    await navigate(browserRun, "unsupported");
    await dispatch(browserRun.client, "image-a", "click");
    const state = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.panelText.includes("not supported") &&
        value.test.imagePrepareCalls === 1
        ? value
        : null;
    });

    assert.equal(state.test.imagePrepareCalls, 1);
    assert.match(
      state.panelText,
      /Chrome's on-device image description API is not supported/i
    );
    assert.doesNotMatch(state.panelText, /No descriptors were generated/i);
  });

  await test("browser: generic descriptor labels are filtered before display", async () => {
    await navigate(browserRun, "vague-output");
    await dispatch(browserRun.client, "image-a", "click");
    const state = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.fastPromptCalls === 1 &&
        value.panelText.includes("hard-edged figure-ground separation")
        ? value
        : null;
    });

    assert.doesNotMatch(state.panelText, /\b(minimalist|abstract)\b/i);
    assert.equal(state.chipCount, 6);
    assert.match(state.panelText, /hard-edged figure-ground separation/i);
  });

  await test("browser: model download progress is shown before the fast result", async () => {
    await navigate(browserRun, "download");
    await dispatch(browserRun.client, "image-a", "click");
    const downloading = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return /Downloading Chrome's model — 50%/.test(value.panelText)
        ? value
        : null;
    });
    assert.equal(downloading.test.promptCalls, 0);

    const complete = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.fastPromptCalls === 1 &&
        value.panelText.includes("hard-edged figure-ground separation")
        ? value
        : null;
    });
    assert.equal(complete.test.createCalls, 1);
    assert.equal(complete.test.cloneCalls, 1);
    assert.equal(complete.test.fastPromptCalls, 1);
  });

  await test("browser: full-image source failure stays inside the panel", async () => {
    await navigate(browserRun, "capture-error");
    await dispatch(browserRun.client, "image-a", "click");
    const state = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.panelText.includes("could not read the full-size image") ? value : null;
    });

    assert.equal(state.test.imagePrepareCalls, 1);
    assert.match(state.panelText, /not cropped as a fallback/i);
  });

  await test("browser: a stale analysis cannot overwrite a newer selection", async () => {
    await navigate(browserRun, "slow-first");
    await dispatch(browserRun.client, "image-a", "click");
    await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.promptCalls === 1 ? value : null;
    });
    await dispatch(browserRun.client, "image-b", "click");

    const second = await waitFor(async () => {
      const value = await shadowState(browserRun.client);
      return value.test.fastPromptCalls === 2 &&
        value.panelText.includes("hard-edged figure-ground separation")
        ? value
        : null;
    });
    assert.equal(second.test.promptCalls, 2);

    await new Promise((resolveWait) => setTimeout(resolveWait, 380));
    const settled = await shadowState(browserRun.client);
    assert.match(settled.panelText, /hard-edged figure-ground separation/i);
    assert.equal(settled.bookmarkClasses, 0);
  });

  await test("browser: expected scenarios emit no warning, error, or runtime exception", async () => {
    assert.deepEqual(browserErrors, []);
  });
} finally {
  if (browserRun) {
    await browserRun.stop();
  }
  await new Promise((resolveClose) => fixtureServer.server.close(resolveClose));
}

const failed = testResults.filter((result) => !result.ok);
console.log(
  `\n${testResults.length - failed.length}/${testResults.length} tests passed.`
);

if (failed.length) {
  process.exitCode = 1;
}

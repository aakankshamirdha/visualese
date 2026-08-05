import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

const requiredRuntimeFiles = [
  "manifest.json",
  "background.js",
  "content.js",
  "LICENSE",
  "PRIVACY.md",
  "THIRD_PARTY_NOTICES.md",
  "assets/INTER-OFL.txt",
  "assets/JETBRAINS-MONO-OFL.txt",
  "assets/PLAYWRITE-NO-OFL.txt",
  "assets/inter-latin-400-800.woff2",
  "assets/jetbrains-mono-extra-light.woff2",
  "assets/playwrite-no-variable.woff2",
  "assets/icons/icon-16.png",
  "assets/icons/icon-32.png",
  "assets/icons/icon-48.png",
  "assets/icons/icon-128.png"
];

const expectedIcons = new Map([
  ["assets/icons/icon-16.png", 16],
  ["assets/icons/icon-32.png", 32],
  ["assets/icons/icon-48.png", 48],
  ["assets/icons/icon-128.png", 128]
]);

const expectedStoreAssets = new Map([
  ["store-assets/icon-128.png", [128, 128]],
  ["store-assets/promo-small-440x280.png", [440, 280]],
  ["store-assets/screenshot-01-1280x800.png", [1280, 800]],
  ["store-assets/screenshot-02-settings-1280x800.png", [1280, 800]]
]);

function fail(message) {
  throw new Error(`Release check failed: ${message}`);
}

async function readJson(relativePath) {
  return JSON.parse(await readFile(join(root, relativePath), "utf8"));
}

async function pngDimensions(relativePath) {
  const data = await readFile(join(root, relativePath));
  const signature = "89504e470d0a1a0a";
  if (data.subarray(0, 8).toString("hex") !== signature) {
    fail(`${relativePath} is not a PNG file`);
  }
  return {
    width: data.readUInt32BE(16),
    height: data.readUInt32BE(20)
  };
}

export async function runReleaseChecks() {
  const [manifest, packageJson, background, content, privacy, storeListing] =
    await Promise.all([
      readJson("manifest.json"),
      readJson("package.json"),
      readFile(join(root, "background.js"), "utf8"),
      readFile(join(root, "content.js"), "utf8"),
      readFile(join(root, "PRIVACY.md"), "utf8"),
      readFile(join(root, "docs/CHROME_WEB_STORE_LISTING.md"), "utf8")
    ]);

  if (manifest.manifest_version !== 3) fail("manifest must use version 3");
  if (manifest.version !== packageJson.version) {
    fail("manifest.json and package.json versions differ");
  }
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) {
    fail("release version must use x.y.z format");
  }
  if (!manifest.name || manifest.name.length > 75) {
    fail("manifest name must be 1–75 characters");
  }
  if (!manifest.description || manifest.description.length > 132) {
    fail("manifest description must be 1–132 characters");
  }

  for (const relativePath of requiredRuntimeFiles) {
    const file = await stat(join(root, relativePath));
    if (!file.isFile() || file.size === 0) fail(`${relativePath} is missing`);
  }

  for (const [relativePath, expectedSize] of expectedIcons) {
    const dimensions = await pngDimensions(relativePath);
    if (
      dimensions.width !== expectedSize ||
      dimensions.height !== expectedSize
    ) {
      fail(
        `${relativePath} must be ${expectedSize}x${expectedSize}, got ${dimensions.width}x${dimensions.height}`
      );
    }
  }

  for (const [relativePath, [expectedWidth, expectedHeight]] of
    expectedStoreAssets) {
    const dimensions = await pngDimensions(relativePath);
    if (
      dimensions.width !== expectedWidth ||
      dimensions.height !== expectedHeight
    ) {
      fail(
        `${relativePath} must be ${expectedWidth}x${expectedHeight}, got ${dimensions.width}x${dimensions.height}`
      );
    }
  }

  const iconPaths = Object.values(manifest.icons || {});
  for (const relativePath of expectedIcons.keys()) {
    if (!iconPaths.includes(relativePath)) {
      fail(`manifest does not declare ${relativePath}`);
    }
  }

  const runtimeSource = `${background}\n${content}`;
  const secretPatterns = [
    /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/,
    /AIza[0-9A-Za-z_-]{20,}/,
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/
  ];
  for (const pattern of secretPatterns) {
    if (pattern.test(runtimeSource)) fail(`runtime source matches ${pattern}`);
  }
  if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(runtimeSource)) {
    fail("runtime source contains remote-code-compatible evaluation");
  }
  if (/https?:\/\/(?:localhost|127\.0\.0\.1)/.test(runtimeSource)) {
    fail("runtime source contains a local development endpoint");
  }
  for (const requiredStorageControl of [
    "ENCRYPTED_CLOUD_KEYS_STORAGE_KEY",
    "UNLOCKED_CLOUD_KEYS_STORAGE_KEY",
    "chrome.storage.local",
    "chrome.storage.session",
    'name: "PBKDF2"',
    'name: "AES-GCM"',
    "KEY_DERIVATION_ITERATIONS = 250_000",
    'accessLevel: "TRUSTED_CONTEXTS"',
  ]) {
    if (!background.includes(requiredStorageControl)) {
      fail(`background.js is missing ${requiredStorageControl}`);
    }
  }
  for (const requiredPassphraseControl of [
    "data-eyeword-passphrase",
    "data-eyeword-unlock-keys",
    "data-eyeword-forget-keys"
  ]) {
    if (!content.includes(requiredPassphraseControl)) {
      fail(`content.js is missing ${requiredPassphraseControl}`);
    }
  }
  if (
    /storage\.local\.set\s*\(\s*\{\s*\[LEGACY_CLOUD_KEYS_STORAGE_KEY\]/.test(
      background
    )
  ) {
    fail("background.js writes legacy plaintext keys to local storage");
  }

  for (const requiredDisclosure of [
    "Selected website content",
    "Authentication information",
    "OpenAI",
    "Google",
    "Limited Use",
    "chrome.storage.local",
    "chrome.storage.session",
    "PBKDF2-SHA-256",
    "AES-GCM",
    "passphrase"
  ]) {
    if (!privacy.includes(requiredDisclosure)) {
      fail(`PRIVACY.md is missing ${requiredDisclosure}`);
    }
  }

  if (/\bOWNER\b/.test(`${privacy}\n${storeListing}`)) {
    fail("release documents still contain an OWNER placeholder");
  }
  for (const requiredIdentity of [
    "aakankshamirdha/visualese",
    "aakankshamirdha@gmail.com",
    "Aakanksha Mirdha"
  ]) {
    if (!storeListing.includes(requiredIdentity)) {
      fail(`Store listing is missing ${requiredIdentity}`);
    }
  }

  return {
    version: manifest.version,
    runtimeFiles: requiredRuntimeFiles,
    storeAssets: [...expectedStoreAssets.keys()]
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await runReleaseChecks();
  console.log(
    `Release checks passed for Visualese ${result.version} (${result.runtimeFiles.length} packaged files).`
  );
}

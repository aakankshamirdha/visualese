# Visualese 1.0.1 Chrome Web Store shipping checklist

Last audited: August 5, 2026

This is the source of truth for the first Chrome Web Store submission.

- 🟢 **Done** — completed and verified.
- 🟡 **Needs action** — prepared or started, but not finished.
- ⚪ **Not started** — no work has begun yet.
- 🔴 **Shipping blocker** — must be completed before Store submission or
  public shipping. Red appears beside yellow or grey until that item is done.
- **Codex** items can be verified from the repository or release package.
- **Publisher** items must be completed or confirmed in the Chrome Web Store
  Developer Dashboard by Aakanksha Mirdha.

## 1. Final product and package — Codex

- 🟢 Manifest V3 package with a narrow, clearly stated single purpose.
- 🟢 Extension name is `Visualese — Visual Describer`.
- 🟢 Version `1.0.1` is synchronized across manifest and package metadata.
- 🟢 Only `activeTab`, `scripting`, and `storage` are requested as extension
  permissions.
- 🟢 OpenAI and Gemini host access is limited to their API origins.
- 🟢 General website host access is optional and requested only when needed to
  fetch the selected full-size image.
- 🟢 No remote JavaScript, dynamic code execution, embedded secrets, analytics,
  advertising, accounts, or developer-owned backend.
- 🟢 API keys use passphrase-derived PBKDF2-SHA-256 and AES-256-GCM encryption
  before persistent storage.
- 🟢 Provider disclosure appears before the selected visual and prompt are sent
  to OpenAI or Google.
- 🟢 Privacy policy, Limited Use statement, license, security policy, support
  information, and third-party font notices are included.
- 🟢 Release ZIP builder includes only approved runtime files and places
  `manifest.json` at the ZIP root.
- 🟢 Automated browser regression suite passes: 44/44 tests.
- 🟢 Release audit passes for the packaged runtime.
- 🟢 Exact unpacked-extension behavior has been smoke-tested in Chrome.
- 🟢 Rebuilt `dist/visualese-1.0.1.zip` after the final checklist and asset
  audit. SHA-256:
  `86ab15821084772df9851fcb0e8a709575a27aaba982b2b855052a2aee5d94ea`.

## 2. Final Store assets — Codex + Publisher

- 🟢 Final extension/store icon exists at `store-assets/icon-128.png` and is
  128×128 PNG.
- 🟢 The Store icon exactly matches the 128×128 icon packaged in the extension.
- 🟢 Final small promo image exists at
  `store-assets/promo-small-440x280.png` and is 440×280 PNG.
- 🟢 Final screenshot exists at
  `store-assets/screenshot-01-1280x800.png` and is 1280×800 PNG.
- 🟢 One screenshot satisfies Chrome's minimum; the former second settings
  screenshot is intentionally excluded.
- 🟢 Final icon, promo image, and screenshot were visually inspected at their
  original dimensions on August 5, 2026.
- ⚪ 🔴 **Publisher:** Confirm that every image and artwork visible in the Store
  assets may legally be used in the public listing.
- 🟢 Commit and push the final Store asset changes and this checklist to GitHub.

## 3. Public repository and support — Codex + Publisher

- 🟢 Public repository: `https://github.com/aakankshamirdha/visualese`.
- 🟢 Public support tracker:
  `https://github.com/aakankshamirdha/visualese/issues`.
- 🟢 Public privacy policy:
  `https://aakankshamirdha.github.io/visualese/privacy.html`.
- 🟢 Publisher name: `Aakanksha Mirdha`.
- 🟢 Public support email prepared: `aakankshamirdha@gmail.com`.
- 🟢 Git tag `v1.0.1` exists locally and on GitHub.
- 🟡 Create the GitHub `v1.0.1` release and attach the final
  `dist/visualese-1.0.1.zip` file. This is good release hygiene but is not a
  Chrome Web Store submission blocker.
- ⚪ Optional: add a GitHub social preview image.

## 4. Chrome Web Store publisher account — Publisher

- ⚪ 🔴 Register the Chrome Web Store developer account and pay the one-time fee.
- ⚪ 🔴 Verify the publisher contact email: `aakankshamirdha@gmail.com`.
- ⚪ 🔴 Enable 2-Step Verification on the publishing Google account.
- ⚪ 🔴 Declare Trader or Non-Trader status accurately and complete any required
  identity verification.
- ⚪ 🔴 Confirm that the item will be owned by the intended individual publisher
  or group publisher.
- ⚪ 🔴 Confirm the displayed publisher name is `Aakanksha Mirdha`.

## 5. Create the Store item — Publisher

- ⚪ 🔴 In the Developer Dashboard, choose **Add new item**.
- 🟡 🔴 Upload the final `dist/visualese-1.0.1.zip` package.
- ⚪ 🔴 Confirm the dashboard accepts the manifest, version, permissions, and
  package without warnings.

## 6. Complete the Store Listing tab — Publisher

- 🟡 🔴 Paste the prepared name, summary, and detailed description from
  `docs/CHROME_WEB_STORE_LISTING.md`.
- 🟡 🔴 Select category **Productivity** and language **English**.
- 🟡 🔴 Upload the final `store-assets/icon-128.png`.
- 🟡 🔴 Upload the final `store-assets/promo-small-440x280.png`.
- 🟡 🔴 Upload the final `store-assets/screenshot-01-1280x800.png`.
- 🟡 🔴 Add homepage URL: `https://github.com/aakankshamirdha/visualese`.
- 🟡 🔴 Add support URL: `https://github.com/aakankshamirdha/visualese/issues`.
- ⚪ 🔴 Review the rendered listing for truncation, outdated claims, accidental
  credentials, and image-quality issues.

## 7. Complete the Privacy tab — Publisher

- 🟡 🔴 Paste the single-purpose statement from
  `docs/CHROME_WEB_STORE_PRIVACY.md`.
- 🟡 🔴 Add the prepared justifications for `activeTab`, `scripting`, `storage`,
  OpenAI/Gemini host access, and optional image-origin access.
- 🟡 🔴 Declare handling of website content, user-generated content, and
  authentication information.
- 🟡 🔴 Do not declare browsing history, financial information, health
  information, personal communications, location, contacts, or form data.
- 🟡 🔴 Add privacy-policy URL:
  `https://aakankshamirdha.github.io/visualese/privacy.html`.
- ⚪ 🔴 Complete the Limited Use certification only after verifying that every
  dashboard answer matches the extension, listing, and privacy policy.

## 8. Reviewer access and test instructions — Publisher

- 🟡 Paste the workflow from `docs/CHROME_WEB_STORE_TEST_INSTRUCTIONS.md` into
  the Test instructions tab.
- 🟡 Decide whether to provide a dedicated, tightly budget-limited reviewer API
  key in the private Test instructions area. Never put this key in the ZIP,
  repository, listing, screenshot, or public issue tracker.
- 🟡 Explain that the reviewer creates a passphrase, that the passphrase is not
  stored, and that the saved key locks again after Chrome or Visualese restarts.
- 🟡 Explain how to test an image, GIF, and paused video frame.

## 9. Distribution and submission — Publisher

- ⚪ 🔴 Select free distribution.
- ⚪ 🔴 Choose the desired countries/regions.
- ⚪ 🔴 Choose Public, Unlisted, or Trusted Testers visibility for the first
  release.
- ⚪ If using a separate test listing, label it clearly as a development or
  beta build to avoid repetitive-content issues.
- ⚪ 🔴 Complete a final dashboard review across Package, Store Listing, Privacy,
  Distribution, and Test instructions.
- ⚪ 🔴 Submit the item for review.
- ⚪ Use deferred publishing if you want approval before the public launch.

## 10. After approval — Publisher + Codex

- ⚪ Install the approved Store build in a clean Chrome profile.
- ⚪ Test first-time GPT setup, passphrase creation, restart/unlock, image
  selection, and descriptor rendering.
- ⚪ Test Gemini using a separate valid key.
- ⚪ Test the public privacy, homepage, and support links from the Store page.
- ⚪ Publish the approved item if deferred publishing was used.
- ⚪ Add the Chrome Web Store URL to the GitHub README and repository metadata.
- ⚪ Monitor the support email, Store reviews, API changes, and policy notices.

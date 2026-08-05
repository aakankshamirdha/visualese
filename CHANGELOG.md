# Changelog

All notable changes to Visualese are documented here.

## 1.0.1 — 2026-08-05

- Remove the Chrome-local model in favor of a single-provider GPT or Gemini
  setup, with passphrase-based AES encryption for saved API keys.
- Add inline first-use model and API-key setup, with provider-specific key
  guidance, passphrase unlock, recovery, and a clear-key trash action in
  Settings.
- Refine model selection, descriptor loading, popup positioning, and activation
  tooltip presentation.
- Expand browser regression coverage for onboarding, model selection, key
  management, and responsive UI behavior.

## 1.0.0 — 2026-08-04

- First open-source and Chrome Web Store release candidate.
- Select images, animated GIF frames, and paused video frames.
- Generate technical descriptor pills and color swatches with one selected
  model: GPT or Gemini.
- Keep selected visuals and results session-only.
- Store only model choice, optional prompt, and user-provided cloud keys in the
  current Chrome profile.
- Add inverse light/dark theming, bundled fonts, store icons, privacy
  disclosures, release checks, and deterministic packaging.

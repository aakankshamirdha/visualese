# Contributing to Visualese

Thanks for helping Visualese teach precise visual vocabulary.

## Development

1. Fork and clone the repository.
2. Load the repository root with **Load unpacked** at `chrome://extensions`.
3. Make a focused change.
4. Run `npm test`.
5. Reload the extension and verify the change on a normal webpage.
6. Open a pull request describing the user-visible behavior and test coverage.

The extension deliberately has no build-time dependencies. Keep runtime logic
self-contained for Manifest V3 review. Do not add remote scripts, analytics,
accounts, image persistence, or broader permissions without an explicit design
and privacy review.

Never commit API keys, private images, browser profiles, Chrome Web Store
credentials, signing keys, or `.pem` files. Tests must use obvious fake keys.

By contributing, you agree that your contribution is licensed under the MIT
License.

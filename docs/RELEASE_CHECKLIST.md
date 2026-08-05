# Visualese 1.0.0 release checklist

## Code and package

- [x] Manifest V3
- [x] Narrow single purpose
- [x] Version synchronized across manifest, source, tests, and package metadata
- [x] 16, 32, 48, and 128 pixel PNG icons
- [x] No remote scripts or dynamic code execution
- [x] No embedded API keys or signing material
- [x] Provider-specific disclosure appears before cloud settings are saved
- [x] Cloud API keys are encrypted at rest and the passphrase is not stored
- [x] Privacy policy and Limited Use statement included
- [x] Open-source license and third-party font notices included
- [x] Dependency-free release checker and ZIP builder
- [x] GitHub CI and contribution templates
- [x] `npm test` — 42/42 passed
- [x] `npm run release:check`
- [x] `npm run release:zip`
- [x] Inspect ZIP: `manifest.json` is at its root and no tests/private files are included
- [x] Final unpacked-extension smoke test on Chrome Stable

## GitHub

- [x] Choose the public owner and repository name: `aakankshamirdha/visualese`
- [ ] Create the public repository
- [x] Replace owner placeholders in Store docs
- [ ] Enable Issues and private vulnerability reporting
- [ ] Push `main` and confirm CI passes
- [ ] Add repository description, topics, and social preview
- [ ] Enable GitHub Pages from the `main` branch `/docs` folder
- [ ] Confirm `https://aakankshamirdha.github.io/visualese/privacy.html` is public
- [ ] Create and push tag `v1.0.0`
- [ ] Attach `dist/visualese-1.0.0.zip` to the GitHub release

## Chrome Web Store account

- [ ] Register the publisher and pay the one-time registration fee
- [ ] Verify the publisher contact email: `aakankshamirdha@gmail.com`
- [x] Set the publisher name: `Aakanksha Mirdha`
- [ ] Declare Trader or Non-Trader status and complete verification if required
- [ ] Decide whether the publisher is an individual or a group publisher
- [ ] Enable two-step verification on the Google account

## Store listing

- [ ] Upload `dist/visualese-1.0.0.zip`
- [ ] Paste listing copy from `CHROME_WEB_STORE_LISTING.md`
- [x] Prepare the 128×128 icon, 440×280 promo image, and two 1280×800 screenshots
- [ ] Upload the prepared Store assets
- [ ] Add homepage, support, and privacy-policy URLs
- [ ] Complete the Privacy tab from `CHROME_WEB_STORE_PRIVACY.md`
- [ ] Add reviewer instructions from `CHROME_WEB_STORE_TEST_INSTRUCTIONS.md`
- [ ] Choose free distribution and desired countries
- [ ] Consider Trusted Testers first
- [ ] Review every disclosure against actual behavior
- [ ] Submit for review with deferred publishing enabled

## After approval

- [ ] Install the Store build in a clean Chrome profile
- [ ] Test Chrome Local and both cloud choices
- [ ] Publish the approved item
- [ ] Add the Store URL to the GitHub README
- [ ] Monitor the verified support email and Store reviews

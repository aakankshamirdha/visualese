# Visualese Privacy Policy

Effective: August 4, 2026

Visualese describes a visual that you explicitly select in the browser. It has
no Visualese account, advertising system, analytics service, or developer-owned
backend.

## Data Visualese handles

- **Selected website content:** the image, paused video frame, or GIF frame you
  click while Visualese is active.
- **User-provided content:** an optional custom analysis prompt.
- **Authentication information:** an OpenAI or Gemini API key, only if you
  choose that cloud model and provide a key.
- **Settings:** your selected model and configured/not-configured state.

Visualese does not collect browsing history, page text, form entries, cookies,
precise location, financial information, health information, or contacts.

## How the data is used

- With **Chrome Local**, the selected visual and prompt are processed by
  Chrome's on-device Prompt API. They are not sent to Visualese or a third
  party by the extension.
- With **GPT**, the selected visual and prompt are sent directly over HTTPS to
  OpenAI using the API key you provide.
- With **Gemini**, the selected visual and prompt are sent directly over HTTPS
  to Google using the API key you provide.

Visualese uses this data only to return the visual descriptors you requested.
It does not sell data, use data for advertising, build user profiles, or allow
humans to read selected visuals or prompts.

## Storage and retention

- Selected visuals and generated descriptors exist only in memory for the
  current page session. Visualese does not save them.
- The custom prompt and selected model are stored in `chrome.storage.local` in
  the current Chrome profile.
- API keys are encrypted before they are stored in `chrome.storage.local`.
  Visualese derives an encryption key from the user's passphrase with PBKDF2
  and encrypts the API keys with AES-GCM. The passphrase is not stored.
- After the user enters the passphrase, decrypted keys remain only in
  Chrome's in-memory `chrome.storage.session` area. They are cleared when the
  browser restarts or Visualese is disabled, reloaded, or updated. The user
  then unlocks the saved keys by entering the passphrase again; the API keys
  do not need to be re-entered.
- Users can clear a cloud key from Settings. Removing the extension deletes its
  Chrome-managed local storage.
- OpenAI and Google process cloud requests under their own terms and data
  controls. Visualese sends `store: false` with OpenAI Responses API requests.

## Permissions

Visualese uses `activeTab` and `scripting` only after the toolbar button is
clicked. It uses `storage` for the settings described above. It connects to the
OpenAI or Google API only when that provider is selected. Optional per-site
access is requested only when required to retrieve the original selected image
without page cookies.

## Limited Use

Visualese's use of information received from browser permissions complies with
the Chrome Web Store User Data Policy, including the Limited Use requirements.
Data is used only to provide the extension's single purpose: describing the
visual selected by the user.

## Changes and contact

Material privacy changes will be disclosed in the extension and this policy
before the changed handling begins. Questions and requests can be emailed to
[aakankshamirdha@gmail.com](mailto:aakankshamirdha@gmail.com) or filed in the
[public issue tracker](https://github.com/aakankshamirdha/visualese/issues).
Do not include API keys or private image content in a public issue.

# Chrome Web Store privacy form

Use these answers in the Developer Dashboard and keep them consistent with
`PRIVACY.md` and the in-extension cloud disclosure.

## Single purpose

Visualese analyzes a visual explicitly selected by the user and returns precise
visual-design vocabulary and color descriptors for that visual.

## Permission justifications

**activeTab**
Allows Visualese to inspect and select visual elements only on the current tab
after the user clicks the toolbar button.

**scripting**
Injects the selector and floating results interface into the active tab after
the user activates Visualese.

**storage**
Stores the selected model and optional custom prompt, plus passphrase-encrypted
cloud API keys, in the current Chrome profile. Decrypted keys remain only in
Chrome's in-memory session storage after unlock. Selected visuals and results
are not stored.

**Host access: api.openai.com**
Required only when the user selects GPT. Sends the selected visual and prompt
directly to OpenAI for the requested analysis using the user's own key.

**Host access: generativelanguage.googleapis.com**
Required only when the user selects Gemini. Sends the selected visual and
prompt directly to Google for the requested analysis using the user's own key.

**Optional host access: http/https websites**
Requested per origin only when Visualese must retrieve the original full-size
selected image. Requests omit page cookies and occur only after explicit visual
selection.

## Data-use declarations

Declare that the extension handles:

- Website content: the visual explicitly selected by the user.
- User-generated content: the optional custom analysis prompt.
- Authentication information: an optional OpenAI or Gemini API key.

Do not declare collection of browsing history, financial information, health
information, personal communications, location, contacts, or form data.

## Data handling

- Data is used only for the extension's single purpose.
- Data is not sold or used for advertising, creditworthiness, or lending.
- Visualese does not transfer data to the developer or a developer-owned
  server.
- With a cloud model, the selected visual and prompt are transferred directly
  to the chosen processor—OpenAI or Google—only to provide the analysis.
- No human review is provided by Visualese.
- Selected visuals and results are ephemeral and page-session-only.
- API keys are encrypted with AES-GCM using a key derived from the user's
  passphrase with PBKDF2 before local storage. The passphrase is never stored.
- Decrypted keys exist only in Chrome's in-memory session storage after unlock
  and are cleared on browser restart, extension reload, or extension update.
- Model choice and custom prompt are stored locally in the Chrome profile.

Certify compliance with the Chrome Web Store User Data Policy Limited Use
requirements only after confirming the published privacy policy, listing, and
extension behavior all match these statements.

## Remote code

Visualese does not use remote code. All JavaScript and font assets are packaged
with the extension. OpenAI and Gemini return data only; responses are parsed as
structured descriptor data and never executed.

## Disclosure note for August 2026 policy

The Store listing prominently explains local versus cloud processing. The
Settings view repeats the provider-specific disclosure and encryption notice
immediately beside the API key and passphrase fields. If data handling changes, update
the extension disclosure, Store listing, privacy form, and privacy policy
before releasing that change.

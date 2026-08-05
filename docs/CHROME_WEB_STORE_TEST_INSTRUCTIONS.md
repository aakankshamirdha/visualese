# Reviewer test instructions

Visualese does not require an account.

1. Open a normal HTTPS webpage containing an ordinary image.
2. Click the Visualese toolbar icon.
3. Hover the image and confirm the selection outline and “Click to describe”
   label appear.
4. Click the image. Visualese opens beside it and analyzes the full selected
   visual.
5. Chrome Local is selected by default. On devices where Chrome's on-device
   Prompt API is supported, the extension may first download the local model.
6. Open Settings to verify that exactly one model can be selected. Chrome Local
   requires no key. GPT and Gemini show only the corresponding API-key field,
   one passphrase field, and a provider-specific data disclosure. A cloud key
   requires a passphrase of at least eight characters and is encrypted before
   it is stored. The passphrase is not stored.
7. Pause an HTML video and click its viewport to test paused-frame analysis.

If the review device does not support the on-device Prompt API, Visualese shows
an explicit unsupported state. Cloud-model testing requires a reviewer-owned
OpenAI or Gemini API key; the developer does not provide shared credentials.
After a browser restart or extension update, the reviewer can unlock the saved
cloud key by entering only the same passphrase and clicking **Save**.

Visualese stores no selected visuals or results. Refreshing the page clears the
current result.

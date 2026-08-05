# Security policy

## Supported version

Security fixes are applied to the latest published Visualese version.

## Reporting a vulnerability

Use GitHub's private **Report a vulnerability** flow or email
[aakankshamirdha@gmail.com](mailto:aakankshamirdha@gmail.com). Do not open a
public issue containing an API key, private image, exploit details, Chrome
profile, or signing material.

Include the affected version, reproduction steps, expected impact, and a safe
proof of concept. Maintainers should acknowledge a report within seven days.

## Secrets

Visualese never needs a maintainer's OpenAI or Gemini key. Release and test
artifacts must contain no real credentials. Chrome Web Store signing keys must
be kept outside the repository and outside cloud-synced folders.

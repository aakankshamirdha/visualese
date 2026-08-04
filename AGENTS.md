# Visualese development checks

After changing extension behavior, UI, permissions, or tests:

1. Run `npm test` from this folder.
2. Do not report the update as complete unless the entire suite passes.
3. Treat any new browser warning, console error, runtime exception, persistent
   state, host permission, or bookmark behavior as a regression.
4. For visible UI changes, also inspect the success fixture in a browser:
   `tests/fixture.html?scenario=success`.

The test suite must remain dependency-free and must exercise the real
`content.js` file in desktop Chrome.

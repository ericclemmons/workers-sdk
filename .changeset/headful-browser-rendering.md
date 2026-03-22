---
"wrangler": minor
"miniflare": minor
---

Add `--headful` flag to `wrangler dev` for browser rendering

When developing locally with the Browser Rendering API, you can now pass `--headful` to `wrangler dev` to open the browser in headful (visible) mode instead of headless:

```
wrangler dev --headful
```

This is useful for debugging browser automation scripts.

**Note:** when using `@cloudflare/playwright`, two Chrome windows may appear — the initial blank page and the one created by `browser.newPage()`.
This is expected behavior due to how Playwright handles browser contexts via CDP.

---
"miniflare": minor
---

Add local simulation for browser rendering devtools endpoints

The local browser rendering binding now implements the full set of devtools endpoints, matching the remote Browser Rendering API:

- `GET /v1/limits` — returns local concurrency defaults
- `GET /v1/history` — returns empty array (no persistence in local dev)
- `GET /v1/devtools/session` and `GET /v1/devtools/session/:id` — list and inspect active sessions
- `GET /v1/devtools/browser/:id/json/version`, `/json/list`, `/json`, `/json/protocol` — proxy Chrome's DevTools JSON endpoints
- `PUT /v1/devtools/browser/:id/json/new` — open a new tab
- `GET /v1/devtools/browser/:id/json/activate/:target` and `/json/close/:target` — activate or close a tab
- `GET /v1/devtools/browser/:id/page/:target` — WebSocket connection to a page target
- `GET /v1/devtools/browser/:id` — WebSocket connection to an existing browser session with `cf-browser-session-id` header
- `DELETE /v1/devtools/browser/:id` — close a browser session
- `POST /v1/devtools/browser` — acquire a new session, returning `{ sessionId }`
- `GET /v1/devtools/browser` — acquire a new session and connect via WebSocket in one step, returning `cf-browser-session-id` header

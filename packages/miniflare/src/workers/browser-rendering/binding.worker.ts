import assert from "node:assert";
import { DurableObject } from "cloudflare:workers";
import { CoreBindings } from "../core/constants";
import type { Fetcher } from "@cloudflare/workers-types/experimental";

interface Env {
	[CoreBindings.SERVICE_LOOPBACK]: Fetcher;
	BrowserSession: DurableObjectNamespace<BrowserSession>;
}

function isClosed(ws: WebSocket | undefined): boolean {
	return !ws || ws.readyState === WebSocket.CLOSED;
}

function chromeBaseUrl(wsEndpoint: string): string {
	const u = new URL(wsEndpoint.replace("ws://", "http://"));
	return `http://${u.host}`;
}

export type SessionInfo = {
	wsEndpoint: string;
	sessionId: string;
	startTime: number;
	connectionId?: string;
	connectionStartTime?: number;
};

export class BrowserSession extends DurableObject<Env> {
	sessionInfo?: SessionInfo;
	ws?: WebSocket;
	server?: WebSocket;

	async fetch(request: Request) {
		assert(
			this.sessionInfo !== undefined,
			"sessionInfo must be set before connecting"
		);

		// sometimes the websocket doesn't get the close event, so we need to close them explicitly if needed
		if (isClosed(this.ws) || isClosed(this.server)) {
			this.closeWebSockets();
		} else {
			assert.fail("WebSocket already initialized");
		}

		const webSocketPair = new WebSocketPair();
		const [client, server] = Object.values(webSocketPair);

		server.accept();

		const url = new URL(request.url);
		const wsUrl = (
			url.searchParams.get("ws_url") ?? this.sessionInfo.wsEndpoint
		).replace("ws://", "http://");

		const response = await fetch(wsUrl, {
			headers: {
				Upgrade: "websocket",
			},
		});

		assert(response.webSocket !== null, "Expected a WebSocket response");
		const ws = response.webSocket;

		ws.accept();

		const raw = url.searchParams.get("raw") === "1" || request.headers.get("x-raw-cdp") === "1";

		ws.addEventListener("message", (m) => {
			if (raw) {
				server.send(m.data as string | ArrayBuffer);
			} else {
				// HACK: TODO: Figure out what the chunking mechanism is in @cloudflare/puppeteer and re-chunk the messages here, rather than just naively slicing off the header. This Worker should probably have the increase_websocket_message_size compat flag added
				const string = new TextEncoder().encode(m.data as string);
				const data = new Uint8Array(string.length + 4);
				const view = new DataView(data.buffer);
				view.setUint32(0, string.length, true);
				data.set(string, 4);
				server.send(data);
			}
		});

		server.addEventListener("message", (m) => {
			if (raw) {
				ws.send(m.data as string | ArrayBuffer);
			} else {
				// both @cloudflare/puppeteer and @cloudflare/playwright send ping messages each second,
				// so we use them to check the status of the browser
				if (m.data === "ping") {
					this.#checkStatus().catch((err) => {
						console.error("Error checking browser status:", err);
					});
					return;
				}
				// HACK: TODO: Figure out what the chunking mechanism is in @cloudflare/puppeteer and unchunk the messages here, rather than just naively slicing off the header. This Worker should probably have the increase_websocket_message_size compat flag added
				ws.send(new TextDecoder().decode((m.data as ArrayBuffer).slice(4)));
			}
		});
		const forwardClose = (ws: WebSocket, e: CloseEvent) => {
			// Reserved codes 1005 (No Status Received) and 1006 (Abnormal Closure) are
			// valid in CloseEvent but throw InvalidAccessError when passed to .close().
			if (e.code === 1005 || e.code === 1006) {
				ws.close();
			} else {
				ws.close(e.code, e.reason);
			}
		};
		server.addEventListener("close", (e) => {
			forwardClose(ws, e);
			this.ws = undefined;
		});
		ws.addEventListener("close", (e) => {
			forwardClose(server, e);
			this.server = undefined;
		});
		this.ws = ws;
		this.server = server;
		this.sessionInfo.connectionId = crypto.randomUUID();
		this.sessionInfo.connectionStartTime = Date.now();

		const responseHeaders: Record<string, string> = {};
		const sessionIdHeader = request.headers.get("x-session-id");
		if (sessionIdHeader) {
			responseHeaders["cf-browser-session-id"] = sessionIdHeader;
		}

		return new Response(null, {
			status: 101,
			webSocket: client,
			headers: responseHeaders,
		});
	}

	async setSessionInfo(sessionInfo: SessionInfo) {
		this.sessionInfo = sessionInfo;
	}

	async getSessionInfo(): Promise<SessionInfo | undefined> {
		if (isClosed(this.ws) || isClosed(this.server)) {
			this.closeWebSockets();
		}
		return this.sessionInfo;
	}

	async #checkStatus() {
		if (this.sessionInfo) {
			const url = new URL("http://example.com/browser/status");
			url.searchParams.set("sessionId", this.sessionInfo.sessionId);
			const resp = await this.env[CoreBindings.SERVICE_LOOPBACK].fetch(url);

			if (!resp.ok) {
				// Browser process has exited, close the WebSockets
				this.closeWebSockets();
			}
		}
	}

	closeWebSockets() {
		this.ws?.close();
		this.server?.close();
		this.ws = undefined;
		this.server = undefined;
		if (this.sessionInfo) {
			this.sessionInfo.connectionId = undefined;
			this.sessionInfo.connectionStartTime = undefined;
		}
	}
}

async function acquireSession(env: Env): Promise<SessionInfo> {
	const sessionInfo: SessionInfo = await env[CoreBindings.SERVICE_LOOPBACK]
		.fetch("http://example.com/browser/launch")
		.then((r) => r.json());
	await env.BrowserSession.get(
		env.BrowserSession.idFromName(sessionInfo.sessionId)
	).setSessionInfo(sessionInfo);
	return sessionInfo;
}

async function getActiveSessions(env: Env) {
	const sessionIds = (await env[CoreBindings.SERVICE_LOOPBACK]
		.fetch("http://example.com/browser/sessionIds")
		.then((r) => r.json())) as string[];

	const sessions = await Promise.all(
		sessionIds.map(async (sessionId) => {
			const sessionInfo = await env.BrowserSession.get(
				env.BrowserSession.idFromName(sessionId)
			).getSessionInfo();
			if (!sessionInfo) return null;
			return {
				sessionId: sessionInfo.sessionId,
				startTime: sessionInfo.startTime,
				connectionId: sessionInfo.connectionId,
				connectionStartTime: sessionInfo.connectionStartTime,
			};
		})
	);

	return sessions.filter(Boolean);
}

async function proxyJsonRequest(
	env: Env,
	sessionId: string,
	chromePath: string,
	method = "GET"
): Promise<Response> {
	const sessionInfo = await env.BrowserSession.get(
		env.BrowserSession.idFromName(sessionId)
	).getSessionInfo();
	if (!sessionInfo) {
		return Response.json({ error: "Browser not found" }, { status: 404 });
	}
	const resp = await fetch(`${chromeBaseUrl(sessionInfo.wsEndpoint)}${chromePath}`, { method });
	return new Response(await resp.text(), {
		status: resp.status,
		headers: { "Content-Type": "application/json" },
	});
}

async function proxyPageWebSocket(targetWsUrl: string): Promise<Response> {
	const webSocketPair = new WebSocketPair();
	const [client, server] = Object.values(webSocketPair);

	server.accept();

	const response = await fetch(targetWsUrl.replace("ws://", "http://"), {
		headers: { Upgrade: "websocket" },
	});

	assert(response.webSocket !== null, "Expected a WebSocket response");
	const ws = response.webSocket;
	ws.accept();

	ws.addEventListener("message", (m) => server.send(m.data as string));
	server.addEventListener("message", (m) => ws.send(m.data as string));
	server.addEventListener("close", ({ code, reason }) => ws.close(code, reason));
	ws.addEventListener("close", ({ code, reason }) => server.close(code, reason));

	return new Response(null, { status: 101, webSocket: client });
}

async function connectBrowserSession(
	env: Env,
	sessionId: string
): Promise<Response> {
	const sessionInfo = await env.BrowserSession.get(
		env.BrowserSession.idFromName(sessionId)
	).getSessionInfo();
	if (!sessionInfo) {
		return Response.json({ error: "Browser not found" }, { status: 404 });
	}
	const response = await proxyPageWebSocket(sessionInfo.wsEndpoint);
	const headers = new Headers(response.headers);
	headers.set("cf-browser-session-id", sessionId);
	return new Response(response.body, {
		status: response.status,
		webSocket: (response as any).webSocket,
		headers,
	});
}

export default {
	async fetch(request: Request, env: Env) {
		const url = new URL(request.url);
		const path = url.pathname;
		const method = request.method;

		if (path === "/v1/acquire" && method === "GET") {
			const sessionInfo = await acquireSession(env);
			return Response.json({ sessionId: sessionInfo.sessionId });
		}

		if (path === "/v1/connectDevtools" && method === "GET") {
			const sessionId = url.searchParams.get("browser_session");
			assert(sessionId !== null, "browser_session must be set");
			return env.BrowserSession.get(
				env.BrowserSession.idFromName(sessionId)
			).fetch(request);
		}

		if (path === "/v1/sessions" && method === "GET") {
			return Response.json({ sessions: await getActiveSessions(env) });
		}

		if (path === "/v1/limits" && method === "GET") {
			return Response.json({
				maxConcurrentSessions: 6,
				allowedBrowserAcquisitions: 6,
				timeUntilNextAllowedBrowserAcquisition: 0,
			});
		}

		if (path === "/v1/history" && method === "GET") {
			return Response.json([]);
		}

		const sessionDetailsMatch = path.match(
			/^\/v1\/devtools\/session\/([^/]+)$/
		);
		if (sessionDetailsMatch && method === "GET") {
			const sessionInfo = await env.BrowserSession.get(
				env.BrowserSession.idFromName(sessionDetailsMatch[1])
			).getSessionInfo();
			if (!sessionInfo) {
				return Response.json({ error: "Session not found" }, { status: 404 });
			}
			return Response.json({
				sessionId: sessionInfo.sessionId,
				startTime: sessionInfo.startTime,
				connectionId: sessionInfo.connectionId,
				connectionStartTime: sessionInfo.connectionStartTime,
			});
		}

		if (path === "/v1/devtools/session" && method === "GET") {
			return Response.json(await getActiveSessions(env));
		}

		const jsonActivateMatch = path.match(
			/^\/v1\/devtools\/browser\/([^/]+)\/json\/activate\/([^/]+)$/
		);
		if (jsonActivateMatch && method === "GET") {
			return proxyJsonRequest(env, jsonActivateMatch[1], `/json/activate/${jsonActivateMatch[2]}`);
		}

		const jsonCloseMatch = path.match(
			/^\/v1\/devtools\/browser\/([^/]+)\/json\/close\/([^/]+)$/
		);
		if (jsonCloseMatch && method === "GET") {
			return proxyJsonRequest(env, jsonCloseMatch[1], `/json/close/${jsonCloseMatch[2]}`);
		}

		const jsonVersionMatch = path.match(
			/^\/v1\/devtools\/browser\/([^/]+)\/json\/version$/
		);
		if (jsonVersionMatch && method === "GET") {
			return proxyJsonRequest(env, jsonVersionMatch[1], "/json/version");
		}

		const jsonListMatch = path.match(
			/^\/v1\/devtools\/browser\/([^/]+)\/json\/list$/
		);
		if (jsonListMatch && method === "GET") {
			return proxyJsonRequest(env, jsonListMatch[1], "/json/list");
		}

		const jsonProtocolMatch = path.match(
			/^\/v1\/devtools\/browser\/([^/]+)\/json\/protocol$/
		);
		if (jsonProtocolMatch && method === "GET") {
			return proxyJsonRequest(env, jsonProtocolMatch[1], "/json/protocol");
		}

		const jsonNewMatch = path.match(
			/^\/v1\/devtools\/browser\/([^/]+)\/json\/new$/
		);
		if (jsonNewMatch && method === "PUT") {
			return proxyJsonRequest(
				env,
				jsonNewMatch[1],
				`/json/new?${new URLSearchParams({ url: url.searchParams.get("url") ?? "" })}`,
				"PUT"
			);
		}

		const jsonAliasMatch = path.match(
			/^\/v1\/devtools\/browser\/([^/]+)\/json$/
		);
		if (jsonAliasMatch && method === "GET") {
			return proxyJsonRequest(env, jsonAliasMatch[1], "/json/list");
		}

		const pageMatch = path.match(
			/^\/v1\/devtools\/browser\/([^/]+)\/page\/([^/]+)$/
		);
		if (pageMatch && method === "GET") {
			const sessionInfo = await env.BrowserSession.get(
				env.BrowserSession.idFromName(pageMatch[1])
			).getSessionInfo();
			if (!sessionInfo) {
				return Response.json({ error: "Browser not found" }, { status: 404 });
			}
			return proxyPageWebSocket(
				`${chromeBaseUrl(sessionInfo.wsEndpoint).replace("http://", "ws://")}/devtools/page/${pageMatch[2]}`
			);
		}

		const browserMatch = path.match(/^\/v1\/devtools\/browser\/([^/]+)$/);

		if (browserMatch && method === "DELETE") {
			const closeUrl = new URL("http://example.com/browser/close");
			closeUrl.searchParams.set("sessionId", browserMatch[1]);
			const resp = await env[CoreBindings.SERVICE_LOOPBACK].fetch(closeUrl, { method: "POST" });
			if (resp.status === 404) {
				return Response.json({ error: "Browser not found" }, { status: 404 });
			}
			return Response.json({ status: "closing" });
		}

		if (browserMatch && method === "GET") {
			const sessionId = browserMatch[1];
			const doRequest = new Request(request, { headers: { ...Object.fromEntries(request.headers), "x-raw-cdp": "1", "x-session-id": sessionId } });
			return env.BrowserSession.get(
				env.BrowserSession.idFromName(sessionId)
			).fetch(doRequest);
		}

		if (path === "/v1/devtools/browser" && method === "POST") {
			const sessionInfo = await acquireSession(env);
			return Response.json({ sessionId: sessionInfo.sessionId });
		}

		if (path === "/v1/devtools/browser" && method === "GET") {
			const sessionInfo = await acquireSession(env);
			const sessionId = sessionInfo.sessionId;
			const doRequest = new Request(request, { headers: { ...Object.fromEntries(request.headers), "x-raw-cdp": "1", "x-session-id": sessionId } });
			return env.BrowserSession.get(
				env.BrowserSession.idFromName(sessionId)
			).fetch(doRequest);
		}

		return new Response("Not Found.", { status: 404 });
	},
};

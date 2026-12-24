import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";

import { buildUsageWidgetLine, renderBar, renderWindow } from "../provider-shared/widget.ts";

// Stub only the TUI component; exercise the real fetch, state and lifecycle code.
const source = stripTypeScriptTypes(readFileSync(new URL("../usage-widget.ts", import.meta.url), "utf8"))
	.replace(/^import .*;$/gm, "")
	.replace("export default function", "return function");
const paceTheme = {
	fg: (color, text) => color === "mdCode" || color === "toolDiffAdded" ? `<${color}>${text}</${color}>` : text,
};

test("largest remainders give a 17.2 point difference two cells in either direction", () => {
	assert.equal(renderBar(56, -17.2, paceTheme), "[▓▓▓▓▓<toolDiffAdded>░░</toolDiffAdded>░░░]");
	assert.equal(renderBar(73.2, 17.2, paceTheme), "[▓▓▓▓▓<mdCode>▒▒</mdCode>░░░]");
});

test("pace texture and percentage follow the same Pi theme colors", () => {
	const render = (pct, diff) => stripVTControlCharacters(renderBar(pct, diff, paceTheme));
	assert.equal(render(30, 14.7), "[▓▓<mdCode>▒</mdCode>░░░░░░░]");
	assert.equal(render(15, -15), "[▓▓<toolDiffAdded>░</toolDiffAdded>░░░░░░░]");
	assert.equal(render(30, -1), "[▓▓▓░░░░░░░]");
	assert.equal(render(80, -10), "[▓▓▓▓▓▓▓▓<toolDiffAdded>░</toolDiffAdded>░]");
	assert.equal(render(30, 0), "[▓▓▓░░░░░░░]");
	assert.equal(render(0, -100), "[<toolDiffAdded>░░░░░░░░░░</toolDiffAdded>]");
	assert.equal(render(100, 100), "[<mdCode>▒▒▒▒▒▒▒▒▒▒</mdCode>]");
	const weekly = used => renderWindow({ used, cap: 100, resetAt: 302400000 }, "7d", 604800, paceTheme, 0);
	assert.match(weekly(70), /<mdCode>▒▒<\/mdCode>.*70%.*<mdCode>▲20\.0%<\/mdCode>$/);
	assert.match(weekly(30), /<toolDiffAdded>░░<\/toolDiffAdded>.*30%.*<toolDiffAdded>▼20\.0%<\/toolDiffAdded>$/);
});

test("5h colors pace like 7d but omits the numeric difference", () => {
	const render = used => stripVTControlCharacters(renderWindow({ used, cap: 100, resetAt: 3 * 3600000 }, "5h", 18000, paceTheme, 0));
	assert.match(render(60), /^5h: \[▓▓▓▓<mdCode>▒▒<\/mdCode>░{4}\] 60% ~ \d\d:\d\d$/);
	assert.match(render(20), /^5h: \[▓▓<toolDiffAdded>░░<\/toolDiffAdded>░{6}\] 20% ~ \d\d:\d\d$/);
});

const codexKey = `header.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "account" } }))}.signature`;
function harness({ provider = "opencode-go", key = "sk-test-secret", fetch, credentials, providerAuth, oauth = false, hasUI = true } = {}) {
	const handlers = new Map();
	let widget = "";
	const extension = new Function("buildUsageWidgetLine", "Text", "fetch", source)(buildUsageWidgetLine, class { constructor(text) { this.text = text; } }, fetch);
	extension({ on: (event, handler) => handlers.set(event, handler) });
	const ctx = {
		hasUI, model: { provider },
		modelRegistry: {
			getApiKeyForProvider: credentials ?? (async () => key),
			getProviderAuth: providerAuth ?? (async () => (key ? { auth: { headers: { Authorization: `Bearer ${key}` } } } : undefined)),
			isUsingOAuth: () => oauth,
		},
		ui: { setWidget: (_id, factory) => { widget = factory ? stripVTControlCharacters(factory({}, { fg: (_color, text) => text }).text) : ""; } },
	};
	return {
		get text() { return widget; },
		setOAuth(value) { oauth = value; },
		async emit(event = "session_start", data = {}) {
			if (event === "model_select") ctx.model = data.model;
			handlers.get(event)(data, ctx);
			await new Promise(resolve => setImmediate(resolve));
		},
	};
}
const success = () => Response.json({ access: { meters: { fiveHour: { limitMicroCents: "100", usedMicroCents: "25", resetsAt: null } } } });

test("native OpenAI subscription shows an unavailable notice without resolving or sending credentials", async () => {
	let requests = 0;
	let credentialReads = 0;
	const h = harness({
		provider: "openai", oauth: true,
		credentials: async () => { credentialReads++; return codexKey; },
		fetch: async () => { requests++; return success(); },
	});
	for (const [event, data] of [
		["session_start", {}],
		["agent_end", {}],
		["model_select", { model: { provider: "openai" } }],
	]) {
		await h.emit(event, data);
		assert.match(h.text, /OpenAI subscription: quota query unavailable/);
		assert.match(h.text, /https:\/\/chatgpt\.com\/settings\/usage/);
		assert.doesNotMatch(h.text, /refresh failed|\d+%|5h:|7d:/);
	}
	assert.equal(requests, 0);
	assert.equal(credentialReads, 0);
});

test("OpenAI API keys and non-interactive sessions stay hidden without usage requests", async () => {
	let requests = 0;
	let credentialReads = 0;
	for (const options of [{ oauth: false }, { oauth: true, hasUI: false }]) {
		const h = harness({
			provider: "openai", ...options,
			credentials: async () => { credentialReads++; return codexKey; },
			fetch: async () => { requests++; return success(); },
		});
		await h.emit();
		await h.emit("agent_end");
		await h.emit("model_select", { model: { provider: "openai" } });
		assert.equal(h.text, "");
	}
	assert.equal(requests, 0);
	assert.equal(credentialReads, 0);
});

test("model switching isolates native OpenAI notices from cached legacy Codex quota", async () => {
	let requests = 0;
	const h = harness({
		provider: "openai-codex", key: codexKey, oauth: true,
		fetch: async () => {
			requests++;
			return Response.json({ rate_limit: { primary_window: { used_percent: 37, reset_at: 0 } } });
		},
	});
	await h.emit();
	assert.match(h.text, /5h:.*37%/);
	await h.emit("model_select", { model: { provider: "openai" } });
	assert.match(h.text, /quota query unavailable/);
	assert.doesNotMatch(h.text, /37%|5h:/);
	await h.emit("model_select", { model: { provider: "unsupported" } });
	assert.equal(h.text, "");
	await h.emit("model_select", { model: { provider: "openai-codex" } });
	assert.match(h.text, /5h:.*37%/);
	assert.equal(requests, 1);
});

test("OpenAI notices follow OAuth login and logout without caching the auth mode", async () => {
	const h = harness({ provider: "openai", oauth: true });
	await h.emit();
	assert.match(h.text, /quota query unavailable/);
	h.setOAuth(false);
	await h.emit("agent_end");
	assert.equal(h.text, "");
	h.setOAuth(true);
	await h.emit("model_select", { model: { provider: "openai" } });
	assert.match(h.text, /quota query unavailable/);
});

test("late usage refresh cannot replace an OpenAI subscription notice", async () => {
	let resolve;
	const h = harness({ oauth: true, fetch: () => new Promise(r => { resolve = r; }) });
	await h.emit();
	await h.emit("model_select", { model: { provider: "openai" } });
	resolve(success());
	await new Promise(r => setImmediate(r));
	assert.match(h.text, /quota query unavailable/);
	assert.doesNotMatch(h.text, /25%/);
});

test("shows HTTP status and API message, redacts credentials and bounds terminal text", async () => {
	const h = harness({ fetch: async () => Response.json({ error: { message: `denied sk-test-secret Bearer another-secret\n\u001b[31m${"x".repeat(500)}` } }, { status: 401, statusText: "Unauthorized" }) });
	await h.emit();
	assert.match(h.text, /opencode-go usage: refresh failed.*HTTP 401 Unauthorized: denied/);
	assert.match(h.text, /\[redacted\]/);
	assert.doesNotMatch(h.text, /sk-test-secret|another-secret|[\n\u001b]/);
	assert.ok(h.text.length < 400);
	assert.ok(h.text.endsWith("…"));
});

test("Codex shows non-JSON API errors", async () => {
	const h = harness({ provider: "openai-codex", key: codexKey, fetch: async () => new Response("upstream unavailable", { status: 503 }) });
	await h.emit();
	assert.match(h.text, /openai-codex usage:.*HTTP 503.*upstream unavailable/);
});

test("reports network causes, timeout, invalid JSON and missing credentials", async () => {
	for (const [options, expected] of [
		[{ fetch: async () => { throw new TypeError("fetch failed", { cause: new Error("ECONNRESET") }); } }, /fetch failed.*ECONNRESET/],
		[{ fetch: async () => { throw new DOMException("request timed out", "TimeoutError"); } }, /TimeoutError.*timed out/],
		[{ fetch: async () => new Response("not json") }, /Invalid usage JSON response/],
		[{ key: undefined, credentials: async () => undefined }, /No API credentials/],
		[{ credentials: async () => { throw new Error("credential refresh failed"); } }, /credential refresh failed/],
		[{ provider: "openai-codex", key: "invalid" }, /Missing ChatGPT account ID/],
	]) {
		const h = harness(options);
		await h.emit();
		assert.match(h.text, expected);
	}
});

test("retains old data on failure and clears errors after recovery", async () => {
	let fail = false;
	const h = harness({ fetch: async () => fail ? new Response("rate limited", { status: 429 }) : success() });
	await h.emit();
	assert.match(h.text, /25%/);
	fail = true;
	await h.emit(); // Session start forces a refresh, even with a recent cache.
	assert.match(h.text, /25%/);
	assert.match(h.text, /refresh failed \(stale data\).*HTTP 429.*rate limited/);
	fail = false;
	await h.emit("agent_end");
	assert.match(h.text, /25%/);
	assert.doesNotMatch(h.text, /refresh failed|429/);
});

test("HTTP status survives an unreadable error body", async () => {
	const h = harness({ fetch: async () => ({ ok: false, status: 502, statusText: "Bad Gateway", text: async () => { throw new Error("body failure"); } }) });
	await h.emit();
	assert.match(h.text, /HTTP 502 Bad Gateway/);
});

test("late failures do not overwrite another provider or a shut down session", async () => {
	for (const event of ["model_select", "session_shutdown"]) {
		let reject;
		const h = harness({ fetch: () => new Promise((_resolve, r) => { reject = r; }) });
		await h.emit();
		await h.emit(event, { model: { provider: "unsupported" } });
		reject(new Error("late failure"));
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(h.text, "");
	}
});

// Shape of https://opencode.ai/console/api/go/status, which the console UI reads.
const opencodeGoStatusPayload = {
	subscriberUserId: "acc_test",
	product: "go",
	access: {
		startsAt: "2026-10-19T05:36:40.000Z",
		endsAt: "2026-11-19T05:36:40.000Z",
		meters: {
			fiveHour: {
				startsAt: "2026-10-19T05:47:30.000Z",
				resetsAt: "2026-10-19T10:47:30.000Z",
				limitMicroCents: "1200000000",
				usedMicroCents: "21977365",
			},
			week: {
				startsAt: "2026-10-19T00:00:00.000Z",
				resetsAt: "2026-10-26T00:00:00.000Z",
				limitMicroCents: "3000000000",
				usedMicroCents: "21977365",
			},
			month: {
				resetsAt: "2026-11-19T05:36:40.000Z",
				limitMicroCents: "6000000000",
				usedMicroCents: "21977365",
			},
		},
	},
};

test("opencode-go reads exact meters and matches the console rounding", async () => {
	let requests = 0;
	let lastUrl = "";
	let lastHeaders = {};
	const key = "oc_sk_90102cca9a62_testKey123456";
	const h = harness({
		provider: "opencode-go",
		key,
		fetch: async (url, options) => {
			requests++;
			lastUrl = url;
			lastHeaders = options?.headers ?? {};
			return Response.json(opencodeGoStatusPayload);
		},
	});

	await h.emit("session_start", { model: { id: "claude-haiku-5-5", provider: "opencode-go" } });
	assert.equal(lastUrl, "https://opencode.ai/console/api/go/status");
	assert.equal(lastHeaders.Authorization, `Bearer ${key}`);
	assert.equal(requests, 1);
	// 21,977,365 / 1,200,000,000 = 1.83% -> 2%; /3,000,000,000 = 0.73% -> 1%; /6,000,000,000 = 0.37% -> 0%.
	// The zen /go/v1/usage endpoint truncates these to 1%, 0% and 0%.
	assert.match(h.text, /5h: \[[^\]]*\] 2%/);
	assert.match(h.text, /7d: \[[^\]]*\] 1%/);
	assert.match(h.text, /30d: \[[^\]]*\] 0%/);
});

test("opencode-go uses one endpoint instead of retrying usage fallbacks", async () => {
	const calledUrls = [];
	const h = harness({
		provider: "opencode-go",
		key: "oc_sk_test_token",
		fetch: async (url) => {
			calledUrls.push(url);
			return Response.json(opencodeGoStatusPayload);
		},
	});
	await h.emit("session_start", { model: { id: "claude-haiku-5-5", provider: "opencode-go" } });
	assert.deepEqual(calledUrls, ["https://opencode.ai/console/api/go/status"]);
});

test("opencode-go skips meters without usable limits and follows model changes", async () => {
	let requests = 0;
	const h = harness({
		provider: "opencode-go",
		key: "oc_sk_test_token",
		fetch: async () => {
			requests++;
			return Response.json({
				access: {
					startsAt: "2026-10-19T05:36:40.000Z",
					meters: {
						fiveHour: {
							startsAt: "2026-10-19T05:47:30.000Z",
							resetsAt: "2026-10-19T10:47:30.000Z",
							limitMicroCents: "1200000000",
							usedMicroCents: "600000000",
						},
						week: { resetsAt: "2026-10-26T00:00:00.000Z", limitMicroCents: "0", usedMicroCents: "1" },
						month: null,
					},
				},
			});
		},
	});
	await h.emit("session_start", { model: { id: "claude-haiku-5-5", provider: "opencode-go" } });
	assert.match(h.text, /5h: \[[^\]]*\] 50%/);
	assert.doesNotMatch(h.text, /7d:/);
	assert.doesNotMatch(h.text, /30d:/);

	await h.emit("model_select", { model: { id: "glm-4.6", provider: "opencode-go" } });
	assert.match(h.text, /5h: \[[^\]]*\] 50%/);
	assert.equal(requests, 1);
});

test("opencode-go redacts oc_sk_ tokens and surfaces the console error tag", async () => {
	const token = "oc_sk_90102cca9a62_secretToken";
	const h = harness({
		provider: "opencode-go",
		key: token,
		fetch: async () => Response.json({ _tag: "Unauthorized" }, { status: 401, statusText: "Unauthorized" }),
	});
	await h.emit("session_start", { model: { id: "claude-haiku-5-5", provider: "opencode-go" } });
	assert.match(h.text, /opencode-go usage: refresh failed.*HTTP 401 Unauthorized: Unauthorized/);
	assert.doesNotMatch(h.text, new RegExp(token));
});

test("opencode-go redacts oc_sk_ tokens echoed by a failing console response", async () => {
	const token = "oc_sk_90102cca9a62_secretToken";
	const h = harness({
		provider: "opencode-go",
		key: token,
		fetch: async () => Response.json({ _tag: `invalid token ${token} Bearer ${token}` }, { status: 403, statusText: "Forbidden" }),
	});
	await h.emit("session_start", { model: { id: "claude-haiku-5-5", provider: "opencode-go" } });
	assert.match(h.text, /\[redacted\]/);
	assert.doesNotMatch(h.text, new RegExp(token));
});

const xaiBillingPayload = {
	config: {
		currentPeriod: {
			type: "USAGE_PERIOD_TYPE_WEEKLY",
			start: "2026-11-19T06:03:23.888+00:00",
			end: "2026-11-26T06:03:23.888+00:00",
		},
		creditUsagePercent: 1.0,
		productUsage: [{ product: "Api", usagePercent: 1.0 }],
		isUnifiedBillingUser: true,
		prepaidBalance: { val: 0 },
		billingPeriodStart: "2026-11-19T06:03:23.888+00:00",
		billingPeriodEnd: "2026-11-26T06:03:23.888+00:00",
	},
};

test("xai OAuth reads weekly credit usage from cli-chat-proxy billing endpoint", async () => {
	let requests = 0;
	let lastUrl = "";
	let lastHeaders = {};
	const token = "eyJhbGciOiJSUzI1NiJ9.payload.sig";
	const h = harness({
		provider: "xai",
		key: token,
		oauth: true,
		fetch: async (url, options) => {
			requests++;
			lastUrl = url;
			lastHeaders = options?.headers ?? {};
			return Response.json(xaiBillingPayload);
		},
	});

	await h.emit("session_start", { model: { id: "grok-4", provider: "xai" } });
	assert.equal(lastUrl, "https://cli-chat-proxy.grok.com/v1/billing?format=credits");
	assert.equal(lastHeaders.Authorization, `Bearer ${token}`);
	assert.equal(lastHeaders["x-xai-token-auth"], "xai-grok-cli");
	assert.equal(requests, 1);
	assert.match(h.text, /7d: \[[^\]]*\] 1% ~ (Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d{2}:\d{2} [▲▼]\d+\.\d%/);
});

test("xai OAuth treats omitted proto3 creditUsagePercent as 0% when currentPeriod is active", async () => {
	const h = harness({
		provider: "xai",
		key: "xai-oauth-token",
		oauth: true,
		fetch: async () => Response.json({
			config: {
				currentPeriod: {
					type: "USAGE_PERIOD_TYPE_WEEKLY",
					start: "2026-11-19T06:03:23.888+00:00",
					end: "2026-11-26T06:03:23.888+00:00",
				},
				isUnifiedBillingUser: true,
			},
		}),
	});

	await h.emit();
	assert.match(h.text, /7d: \[[▓▒░]{10}\] 0%/);
});

test("xai API keys and non-interactive sessions stay hidden without usage requests", async () => {
	let requests = 0;
	let credentialReads = 0;
	for (const options of [{ oauth: false }, { oauth: true, hasUI: false }]) {
		const h = harness({
			provider: "xai",
			...options,
			credentials: async () => { credentialReads++; return "xai-secret-key"; },
			fetch: async () => { requests++; return Response.json(xaiBillingPayload); },
		});
		await h.emit();
		await h.emit("agent_end");
		await h.emit("model_select", { model: { id: "grok-4", provider: "xai" } });
		assert.equal(h.text, "");
	}
	assert.equal(requests, 0);
	assert.equal(credentialReads, 0);
});

test("xai follows OAuth login and logout without showing cached data in API key mode", async () => {
	let requests = 0;
	const h = harness({
		provider: "xai",
		key: "xai-oauth-token",
		oauth: true,
		fetch: async () => {
			requests++;
			return Response.json({
				config: {
					currentPeriod: {
						type: "USAGE_PERIOD_TYPE_WEEKLY",
						start: "2026-11-19T06:03:23.888+00:00",
						end: "2026-11-26T06:03:23.888+00:00",
					},
					creditUsagePercent: 42,
				},
			});
		},
	});
	await h.emit();
	assert.match(h.text, /7d:.*42%/);
	assert.equal(requests, 1);

	h.setOAuth(false);
	await h.emit("agent_end");
	assert.equal(h.text, "");
	assert.equal(requests, 1);

	h.setOAuth(true);
	await h.emit("model_select", { model: { id: "grok-4", provider: "xai" } });
	assert.match(h.text, /7d:.*42%/);
});

test("xai falls back to legacy monthlyLimit and redacts xai- tokens on error", async () => {
	const legacy = harness({
		provider: "xai",
		key: "xai-oauth-token",
		oauth: true,
		fetch: async () => Response.json({
			config: {
				monthlyLimit: { val: 200 },
				used: { val: 50 },
				billingPeriodStart: "2026-11-01T00:00:00+00:00",
				billingPeriodEnd: "2026-12-01T00:00:00+00:00",
			},
		}),
	});
	await legacy.emit();
	assert.match(legacy.text, /30d: \[[^\]]*\] 25%/);

	const failing = harness({
		provider: "xai",
		key: "xai-secret-12345",
		oauth: true,
		fetch: async () => Response.json({ error: { message: "bad key xai-other-99999 Bearer xai-secret-12345" } }, { status: 401, statusText: "Unauthorized" }),
	});
	await failing.emit();
	assert.match(failing.text, /xai usage: refresh failed.*HTTP 401 Unauthorized/);
	assert.doesNotMatch(failing.text, /xai-secret-12345|xai-other-99999/);
});

test("google-ai-ultra reads monthly allowance via getProviderAuth Bearer header and caches across models", async () => {
	let requests = 0;
	let apiKeyReads = 0;
	let lastUrl = "";
	let lastHeaders = {};
	const token = "ya29.google-ultra-secret-token";
	const h = harness({
		provider: "google-ai-ultra",
		oauth: true,
		credentials: async () => { apiKeyReads++; return undefined; },
		providerAuth: async () => ({ auth: { headers: { authorization: `Bearer ${token}` } } }),
		fetch: async (url, options) => {
			requests++;
			lastUrl = url;
			lastHeaders = options?.headers ?? {};
			return Response.json({
				remainingPercentage: 99.3,
				resetTime: "2027-01-01T08:00:00Z",
				modelUsages: [{ modelId: "gemini-4-neon", usedPercentage: 100 }],
			});
		},
	});

	await h.emit("session_start", { model: { id: "gemini-4-neon", provider: "google-ai-ultra" } });
	assert.equal(apiKeyReads, 0);
	assert.equal(lastUrl, "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota");
	assert.equal(lastHeaders.Authorization, `Bearer ${token}`);
	assert.equal(requests, 1);
	assert.match(h.text, /30d: \[[▓▒░]{10}\] 1% ~ \d{2}-\d{2} \d{2}:\d{2} [▲▼]\d+\.\d%/);

	await h.emit("model_select", { model: { id: "gemini-4-carbon", provider: "google-ai-ultra" } });
	assert.equal(requests, 1);
	assert.match(h.text, /30d: \[[▓▒░]{10}\] 1%/);
});

test("google-ai-ultra rejects missing remainingPercentage without treating it as exhausted and retains stale data", async () => {
	let missing = false;
	const h = harness({
		provider: "google-ai-ultra",
		key: "ya29.google-ultra-token",
		oauth: true,
		fetch: async () => Response.json(
			missing ? { resetTime: "2027-01-01T08:00:00Z" } : { remainingPercentage: 75, resetTime: "2027-01-01T08:00:00Z" },
		),
	});

	await h.emit();
	assert.match(h.text, /30d: \[[▓▒░]{10}\] 25%/);

	missing = true;
	await h.emit();
	assert.match(h.text, /30d: \[[▓▒░]{10}\] 25%/);
	assert.match(h.text, /google-ai-ultra usage: refresh failed \(stale data\) — Error: Missing remainingPercentage/);
});

test("google-ai-ultra surfaces auth errors and redacts ya29 tokens on HTTP failure", async () => {
	const missingCreds = harness({
		provider: "google-ai-ultra",
		oauth: true,
		providerAuth: async () => undefined,
		fetch: async () => Response.json({ remainingPercentage: 50 }),
	});
	await missingCreds.emit();
	assert.match(missingCreds.text, /google-ai-ultra usage: refresh failed.*No API credentials/);

	const token = "ya29.secret_google_access_token";
	const failing = harness({
		provider: "google-ai-ultra",
		oauth: true,
		providerAuth: async () => ({ auth: { headers: { Authorization: `Bearer ${token}` } } }),
		fetch: async () => Response.json(
			{ error: { message: `invalid token ${token} and ya29.another_secret_token` } },
			{ status: 401, statusText: "Unauthorized" },
		),
	});
	await failing.emit();
	assert.match(failing.text, /google-ai-ultra usage: refresh failed.*HTTP 401 Unauthorized/);
	assert.doesNotMatch(failing.text, /ya29\.secret_google_access_token|ya29\.another_secret_token/);
});

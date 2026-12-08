import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const source = stripTypeScriptTypes(readFileSync(new URL("../read-url.ts", import.meta.url), "utf8"))
	.replace(/^import .*;$/gm, "")
	.replace(/^export default function/gm, "function");

const mockType = {
	Object: (props) => ({ type: "object", props }),
	String: (opts) => ({ type: "string", opts }),
	Integer: (opts) => ({ type: "integer", opts }),
	Boolean: (opts) => ({ type: "boolean", opts }),
	Optional: (inner) => ({ optional: true, inner }),
};

class MockText {
	constructor(text = "") {
		this.text = text;
	}
	setText(text) {
		this.text = text;
	}
}

const moduleFactory = new Function(
	"Text",
	"Type",
	"createHash",
	"mkdir",
	"readFile",
	"rename",
	"writeFile",
	"os",
	"path",
	`${source}\nreturn { default: jinaReaderExtension, fetchFromJina, fetchFromJinaWithRetry, sleepWithSignal, errorMessage, JinaFetchError };`,
);

const { fetchFromJina, sleepWithSignal } = moduleFactory(
	MockText,
	mockType,
	createHash,
	mkdir,
	readFile,
	rename,
	writeFile,
	os,
	path,
);

function mockResponse(status, body) {
	return {
		ok: status >= 200 && status < 300,
		status,
		async text() {
			return body;
		},
	};
}

async function withMockEnv({ fetchImpl, apiKey }, fn) {
	const originalFetch = globalThis.fetch;
	const originalKey = process.env.JINA_API_KEY;
	globalThis.fetch = fetchImpl;
	if (apiKey === undefined) {
		delete process.env.JINA_API_KEY;
	} else {
		process.env.JINA_API_KEY = apiKey;
	}
	try {
		return await fn();
	} finally {
		globalThis.fetch = originalFetch;
		if (originalKey === undefined) {
			delete process.env.JINA_API_KEY;
		} else {
			process.env.JINA_API_KEY = originalKey;
		}
	}
}

test("retries transient fetch errors with exponential backoff and succeeds", async () => {
	const delays = [];
	let calls = 0;

	const result = await withMockEnv(
		{
			fetchImpl: async () => {
				calls++;
				if (calls <= 2) {
					throw new TypeError("fetch failed");
				}
				return mockResponse(200, "# Recovered");
			},
		},
		() => fetchFromJina("https://example.com/doc", undefined, { sleep: async (ms) => { delays.push(ms); } }),
	);

	assert.equal(calls, 3);
	assert.deepEqual(delays, [500, 1000]);
	assert.deepEqual(result, { markdown: "# Recovered", auth: "anonymous" });
});

test("retries HTTP 503 and includes cause details when fetch retries are exhausted", async () => {
	const delays = [];
	let calls = 0;

	await assert.rejects(
		() =>
			withMockEnv(
				{
					fetchImpl: async () => {
						calls++;
						if (calls === 1) return mockResponse(503, "Service Unavailable");
						const cause = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
						throw new TypeError("fetch failed", { cause });
					},
				},
				() => fetchFromJina("https://example.com/down", undefined, { sleep: async (ms) => { delays.push(ms); } }),
			),
		/Jina Reader failed before API-key retry\. Anonymous: fetch failed \(ECONNRESET: socket hang up\)/,
	);

	assert.equal(calls, 3);
	assert.deepEqual(delays, [500, 1000]);
});

test("does not backoff-retry non-transient HTTP 404 responses", async () => {
	const delays = [];
	let calls = 0;

	await assert.rejects(
		() =>
			withMockEnv(
				{
					fetchImpl: async () => {
						calls++;
						return mockResponse(404, "Not Found");
					},
				},
				() => fetchFromJina("https://example.com/missing", undefined, { sleep: async (ms) => { delays.push(ms); } }),
			),
		/HTTP 404/,
	);

	assert.equal(calls, 1);
	assert.deepEqual(delays, []);
});

test("immediately falls back to API key on HTTP 429 and applies backoff retry to API-key request", async () => {
	const delays = [];
	const authHeaders = [];
	let calls = 0;

	const result = await withMockEnv(
		{
			apiKey: "test-jina-key",
			fetchImpl: async (_url, init) => {
				calls++;
				authHeaders.push(init?.headers?.Authorization ?? null);
				if (calls === 1) return mockResponse(429, JSON.stringify({ readableMessage: "Rate limited" }));
				if (calls === 2) throw new TypeError("fetch failed");
				return mockResponse(200, "# Via API Key");
			},
		},
		() => fetchFromJina("https://example.com/quota", undefined, { sleep: async (ms) => { delays.push(ms); } }),
	);

	assert.equal(calls, 3);
	assert.deepEqual(authHeaders, [null, "Bearer test-jina-key", "Bearer test-jina-key"]);
	assert.deepEqual(delays, [500]);
	assert.deepEqual(result, { markdown: "# Via API Key", auth: "api-key" });
});

test("falls back to API key on anonymous HTTP 401 and 403", async () => {
	for (const status of [401, 403]) {
		const delays = [];
		const authHeaders = [];
		let calls = 0;

		const result = await withMockEnv(
			{
				apiKey: "test-jina-key",
				fetchImpl: async (_url, init) => {
					calls++;
					authHeaders.push(init?.headers?.Authorization ?? null);
					if (calls === 1) return mockResponse(status, "Forbidden");
					return mockResponse(200, `# Recovered from ${status}`);
				},
			},
			() => fetchFromJina(`https://example.com/auth-${status}`, undefined, { sleep: async (ms) => { delays.push(ms); } }),
		);

		assert.equal(calls, 2);
		assert.deepEqual(authHeaders, [null, "Bearer test-jina-key"]);
		assert.deepEqual(delays, []);
		assert.deepEqual(result, { markdown: `# Recovered from ${status}`, auth: "api-key" });
	}
});

test("reports combined guidance when both anonymous and API-key requests receive HTTP 403", async () => {
	let calls = 0;

	await assert.rejects(
		() =>
			withMockEnv(
				{
					apiKey: "test-jina-key",
					fetchImpl: async () => {
						calls++;
						return mockResponse(403, "Forbidden");
					},
				},
				() => fetchFromJina("https://example.com/blocked"),
			),
		/Access was forbidden\. Check that JINA_API_KEY has Reader API access and that the target URL allows public access\./,
	);

	assert.equal(calls, 2);
});

test("does not retry aborted requests and cancels backoff sleep on abort", async () => {
	const controller = new AbortController();
	let calls = 0;

	await assert.rejects(
		() =>
			withMockEnv(
				{
					fetchImpl: async () => {
						calls++;
						controller.abort();
						throw new DOMException("Aborted", "AbortError");
					},
				},
				() => fetchFromJina("https://example.com/abort", controller.signal),
			),
		/Aborted/,
	);
	assert.equal(calls, 1);

	const sleepController = new AbortController();
	const pending = sleepWithSignal(10_000, sleepController.signal);
	sleepController.abort(new DOMException("Cancelled during backoff", "AbortError"));
	await assert.rejects(() => pending, /Cancelled during backoff/);
});

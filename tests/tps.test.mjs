import assert from "node:assert/strict";
import test from "node:test";
import extension from "../tps.ts";

function assistant({ input = 0, output = 1, cacheRead = 0, cacheWrite = 0 } = {}) {
	return {
		role: "assistant",
		usage: { input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite },
	};
}

function notification(messages, fg = (_, text) => text, coldStart = false) {
	const handlers = new Map();
	const notices = [];
	extension({ on: (name, handler) => handlers.set(name, handler) });
	const originalNow = Date.now;
	let now = 0;
	Date.now = () => now;
	try {
		const branch = coldStart ? [] : [{ type: "message", message: assistant() }];
		handlers.get("agent_start")({}, { sessionManager: { getBranch: () => branch } });
		now = 1000;
		handlers.get("agent_end")({ messages }, { hasUI: true, ui: { theme: { fg }, notify: (text, level) => notices.push({ text, level }) } });
	} finally {
		Date.now = originalNow;
	}
	return notices;
}

test("reports aggregate prompt cache-hit percentage after total, including cache writes in the denominator", () => {
	const notices = notification([
		assistant({ input: 10, output: 5, cacheRead: 80, cacheWrite: 10 }),
		{ role: "toolResult", usage: { input: 1000, cacheRead: 1000 } },
		assistant({ input: 10, output: 5, cacheRead: 10, cacheWrite: 90 }),
	]);
	assert.deepEqual(notices, [{ text: "TPS 10.0 tok/s. out 10, in 20, total 220, cache hit 43%, 1.0s", level: "info" }]);
});

test("inherits the notification color from 80% up to but excluding 95%", () => {
	for (const hits of [800, 875, 949]) {
		const messages = [assistant({ input: 1000 - hits, cacheRead: hits })];
		const [notice] = notification(messages, () => assert.fail("unexpected color override"));
		assert.equal(notice.level, "info");
		assert.ok(notice.text.endsWith(`, cache hit ${Math.round(hits / 10)}%, 1.0s`));
	}
});

test("omits cache-hit percentage when there are no prompt tokens", () => {
	assert.deepEqual(notification([assistant({ output: 3 })]), [
		{ text: "TPS 3.0 tok/s. out 3, in 0, total 3, 1.0s", level: "info" },
	]);
});

test("colors only the percentage using the unrounded rate", () => {
	const fg = (color, text) => `<${color}>${text}</${color}>`;
	for (const [hits, color] of [[0, "error"], [499, "error"], [500, "warning"], [799, "warning"], [950, "success"]]) {
		const [notice] = notification([assistant({ input: 1000 - hits, cacheRead: hits })], fg);
		assert.equal(notice.level, "info");
		assert.ok(notice.text.endsWith(`, cache hit <${color}>${Math.round(hits / 10)}%</${color}><dim>, 1.0s</dim>`));
	}
	assert.match(notification([assistant({ input: 10 })], fg, true)[0].text, /cache hit 0%, 1\.0s$/);
});

test("distinguishes full hits and near-full partial hits", () => {
	assert.match(notification([assistant({ input: 10 })])[0].text, /cache hit 0%, 1\.0s$/);
	assert.match(notification([assistant({ cacheRead: 10_000 })])[0].text, /total 10,001, cache hit 100%, 1\.0s$/);
	assert.match(notification([assistant({ input: 14, cacheRead: 986 })])[0].text, /cache hit 99%, 1\.0s$/);
	assert.match(notification([assistant({ input: 5, cacheRead: 995 })])[0].text, /cache hit 99\.5%, 1\.0s$/);
	assert.match(notification([assistant({ input: 6, cacheRead: 9_994 })])[0].text, /cache hit 99\.9%, 1\.0s$/);
	assert.match(notification([assistant({ input: 1, cacheRead: Number.MAX_SAFE_INTEGER - 1 })])[0].text, /cache hit 99\.99999999999999%, 1\.0s$/);
});

test("does not notify when the agent produces no output", () => {
	assert.deepEqual(notification([assistant({ input: 10, output: 0, cacheRead: 5 })]), []);
});

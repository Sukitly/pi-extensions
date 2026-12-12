import assert from "node:assert/strict";
import test from "node:test";

import bashTimeoutExtension from "../bash-timeout.ts";
import disableBackgroundExtension, {
	BASH_BACKGROUND_GUIDANCE,
	detectBackgroundExecution,
} from "../disable-background.ts";
import disableFindExtension from "../disable-find.ts";

function hooks() {
	const handlers = new Map();
	disableBackgroundExtension({ on: (name, handler) => handlers.set(name, handler) });
	return handlers;
}

test("blocks shell background operator '&' in common and subtle forms", () => {
	const hook = hooks().get("tool_call");
	const commands = [
		"sleep 10 &",
		"npm run dev > /tmp/dev.log 2>&1 &",
		"npm run dev >/dev/null 2>&1&",
		"cmd1 & cmd2",
		"cmd1 &\ncmd2",
		"cmd1 & cmd2 & wait",
		"(sleep 10) &",
		"((sleep 10) &)",
		"((sleep 10 &); echo hi)",
		"( (sleep 10 &) )",
		"{ sleep 10; } &",
		"for i in 1 2; do sleep $i & done",
		"echo foo#bar &",
		'echo "a\\"b" &',
		"echo a \\\n&",
		"echo $(sleep 10 &)",
		'echo "$(sleep 10 &)"',
		"echo `sleep 10 &`",
		'echo "`sleep 10 &`"',
		'echo "${x:-$(sleep 10 &)}"',
		"cat <(sleep 10 &)",
		"bash -c 'sleep 10 &'",
		'sh -lc "npm run dev > /tmp/dev.log 2>&1 &"',
		"zsh -eu -c 'sleep 10 &'",
		"bash -o pipefail -c 'sleep 10 &'",
		'eval "sleep 10 &"',
		"case \"$x\" in a) sleep 10 & ;; esac",
		': # pi-disable-find\nexport PATH="/shim:$PATH"\nsleep 10 &',
	];

	for (const command of commands) {
		const input = { command };
		const result = hook({ toolName: "bash", input });
		assert.equal(result?.block, true, command);
		assert.match(result.reason, /NOT executed/, command);
		assert.match(result.reason, /Do not run any background commands/, command);
		assert.match(result.reason, /do not try to work around/, command);
		assert.match(result.reason, /report the problem directly to the user/, command);
		assert.deepEqual(input, { command });
	}
});

test("blocks background and detached commands including wrappers, paths, quotes, and substitutions", () => {
	const hook = hooks().get("tool_call");
	const commands = [
		"nohup npm test > test.log 2>&1",
		"/usr/bin/nohup npm test",
		'"nohup" npm test',
		"'nohup' npm test",
		"\\nohup npm test",
		"FOO=1 nohup npm test",
		"env FOO=1 nohup npm test",
		"env -u FOO nohup npm test",
		"env -S 'nohup sleep 10'",
		"sudo -u root nohup npm test",
		"nice -n 10 nohup npm test",
		"time -p nohup npm test",
		"command nohup npm test",
		"exec nohup npm test",
		"2>/dev/null nohup npm test",
		"if true; then nohup npm test; fi",
		"! nohup npm test",
		"{ nohup npm test; }",
		"setsid npm run build",
		"npm test; disown",
		"builtin disown -a",
		"bg %1",
		"coproc sleep 10",
		"daemonize /usr/bin/sleep 10",
		"start-stop-daemon --start --background --exec /bin/sleep -- 10",
		"systemd-run --user sleep 10",
		"screen -dmS build npm run build",
		"tmux new-session -d 'npm run dev'",
		"at now + 1 minute",
		"batch",
		"echo $(nohup sleep 10)",
		'echo "$(setsid sleep 10)"',
		"echo `nohup sleep 10`",
		"cat <(nohup sleep 10)",
		"bash -c 'nohup npm test'",
		"sh -c 'tmux new -d sleep 10'",
		"eval nohup sleep 10",
		"eval -- 'setsid sleep 10'",
		'case "$x" in a) nohup sleep 10 ;; esac',
		"cat <<'EOF'\nnormal text\nEOF\nnohup sleep 10",
		': # pi-disable-find\nexport PATH="/shim:$PATH"\nnohup npm test',
	];

	for (const command of commands) {
		const input = { command };
		const result = hook({ toolName: "bash", input, parentToolCallId: "codemode-1" });
		assert.equal(result?.block, true, command);
		assert.match(result.reason, /NOT executed/, command);
		assert.match(result.reason, /Do not run any background commands/, command);
		assert.match(result.reason, /do not try to work around/, command);
		assert.match(result.reason, /report the problem directly to the user/, command);
		assert.deepEqual(input, { command });
	}
});

test("allows foreground commands, valid '&' operators, quotes, arithmetic, comments, and heredocs", () => {
	const hook = hooks().get("tool_call");
	const commands = [
		"echo ok",
		"cmd1 && cmd2",
		"cmd1 || cmd2",
		"cmd 2>&1",
		"cmd 1>&2",
		"cmd >&2",
		"cmd 2>&-",
		"cmd &> /dev/null",
		"cmd &>> /tmp/out.log",
		"cmd1 |& rg error",
		"cmd >/dev/null 2>&1 | head -n 20",
		'curl "https://example.com/api?a=1&b=2"',
		"curl https://example.com/api?a=1\\&b=2",
		"echo 'nohup sleep 10 &'",
		'echo "nohup sleep 10 &"',
		"printf '%s\\n' $'it\\'s & nohup'",
		"echo $((a & b))",
		"echo $(( (a & b) | (c & d) ))",
		"(( flags & 1 )) && echo yes",
		"if (( flags & 1 )); then echo yes; fi",
		'echo "${x//a/&}"',
		"echo ${x//a/&}",
		"echo $(echo $((1 & 2)))",
		"rg nohup .",
		'rg "setsid|disown|tmux|screen" .',
		"command -v nohup",
		"command -V tmux",
		"which nohup",
		"type disown",
		"cat nohup.out",
		"echo ok > nohup.out",
		"nohup_flag=1; echo \"$nohup_flag\"",
		"for at in 1 2; do echo \"$at\"; done",
		"for bg in red blue; do echo \"$bg\"; done",
		'case "$x" in nohup) echo a ;& at|batch) echo b ;;& esac',
		"# nohup sleep 10 &\necho ok",
		"echo ok # sleep 10 &",
		"cat <<'EOF'\nnohup sleep 10 &\ntmux new -d foo\nEOF\necho ok",
		"cat <<EOF\nsleep 10 &\nEOF",
		"cat <<-'EOF'\n\tnohup sleep 10 &\n\tEOF\necho ok",
		"cat <<'A' <<'B'\nnohup cmd1 &\nA\nsetsid cmd2 &\nB\necho ok",
		"python3 -c 'print(1 & 2)'",
		"node -e 'console.log(1 & 2)'",
		"bash script.sh -c 'nohup sleep 10 &'",
		"sh -c 'echo ok && ls -la'",
		"eval 'echo \"a & b\"'",
		"git commit -m 'block nohup, disown, and &'",
		"diff <(ls a) <(ls b)",
		"exec 2>&1",
	];

	for (const command of commands) {
		assert.equal(hook({ toolName: "bash", input: { command } }), undefined, command);
	}
});

test("detectBackgroundExecution identifies exact detection kind and token", () => {
	assert.deepEqual(detectBackgroundExecution("sleep 10 &"), { kind: "operator", token: "&" });
	assert.deepEqual(detectBackgroundExecution("/usr/bin/nohup npm test"), {
		kind: "command",
		token: "nohup",
	});
	assert.deepEqual(detectBackgroundExecution("tmux new -d test"), {
		kind: "command",
		token: "tmux",
	});
	assert.equal(detectBackgroundExecution("echo ok && true"), null);
});

test("non-Bash tools and malformed inputs are untouched", () => {
	const hook = hooks().get("tool_call");
	assert.equal(hook({ toolName: "read", input: { path: "nohup.out" } }), undefined);
	assert.equal(hook({ toolName: "write", input: { content: "nohup sleep 10 &" } }), undefined);
	assert.equal(hook({ toolName: "bash", input: {} }), undefined);
});

test("prompt guidance is appended once and states the policy clearly", () => {
	const hook = hooks().get("before_agent_start");
	const result = hook({ systemPrompt: "Base prompt." });
	assert.equal(result.systemPrompt, `Base prompt.\n\n${BASH_BACKGROUND_GUIDANCE}`);
	assert.match(result.systemPrompt, /Do not run any background commands/);
	assert.match(result.systemPrompt, /report the problem directly to the user/);
	assert.equal(hook(result), undefined);
});

test("coexists with disable-find and bash-timeout in either hook order", () => {
	const runPipeline = (order, input) => {
		const toolCallHandlers = [];
		const pi = {
			on(name, handler) {
				if (name === "tool_call") toolCallHandlers.push(handler);
			},
		};
		for (const ext of order) ext(pi);

		for (const handler of toolCallHandlers) {
			const res = handler({ toolName: "bash", input });
			if (res?.block) return res;
		}
		return undefined;
	};

	const orders = [
		[disableFindExtension, bashTimeoutExtension, disableBackgroundExtension],
		[disableBackgroundExtension, bashTimeoutExtension, disableFindExtension],
	];

	for (const order of orders) {
		const blockedBg = runPipeline(order, { command: "nohup npm test &" });
		assert.equal(blockedBg?.block, true);
		assert.match(blockedBg.reason, /Do not run any background commands/);

		const allowedInput = { command: "rg needle . 2>&1" };
		assert.equal(runPipeline(order, allowedInput), undefined);
		assert.equal(allowedInput.timeout, 60);
	}
});

/**
 * Disable Background Commands Extension
 *
 * Blocks agent-initiated Bash invocations that run commands in the background
 * or detach them from the foreground tool execution (for example `&`, `nohup`,
 * `setsid`, `disown`, `bg`, `coproc`, `screen`, `tmux`, `at`, `batch`,
 * `daemonize`, `start-stop-daemon`, and `systemd-run`).
 *
 * Pi's built-in Bash tool remains intact, including the configured shell,
 * command prefix, session cwd, execution backend, and renderer.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const BASH_BACKGROUND_GUIDANCE =
	"Bash background policy: background and detached commands (such as `&`, `nohup`, `setsid`, `disown`, `bg`, `coproc`, `screen`, `tmux`, `at`, `batch`, `daemonize`, `start-stop-daemon`, `systemd-run`) are disabled and rejected before execution. " +
	"Do not run any background commands and do not try to work around Bash timeout limits. " +
	"Run commands synchronously in the foreground; if a command takes too long, times out, or needs background execution, stop and report the problem directly to the user.";

export const BLOCKED_BACKGROUND_COMMANDS = new Set([
	"nohup",
	"setsid",
	"disown",
	"bg",
	"coproc",
	"daemonize",
	"start-stop-daemon",
	"systemd-run",
	"screen",
	"tmux",
	"at",
	"batch",
]);

const PREFIX_KEYWORDS = new Set([
	"if",
	"then",
	"elif",
	"else",
	"while",
	"until",
	"do",
	"!",
]);

const COMMAND_WRAPPERS = new Map<string, Set<string>>([
	["time", new Set()],
	["command", new Set()],
	["builtin", new Set()],
	["exec", new Set(["-a"])],
	["env", new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"])],
	[
		"sudo",
		new Set([
			"-u",
			"-g",
			"-C",
			"-D",
			"-h",
			"-p",
			"-r",
			"-t",
			"-T",
			"-U",
			"--user",
			"--group",
			"--chdir",
		]),
	],
	["nice", new Set(["-n", "--adjustment"])],
	["ionice", new Set(["-c", "-n", "-p", "-P", "-u", "--class", "--classdata"])],
	["stdbuf", new Set(["-i", "-o", "-e", "--input", "--output", "--error"])],
]);

const SHELL_COMMANDS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "fish"]);

const MAX_RECURSION_DEPTH = 16;

export interface BackgroundDetection {
	kind: "operator" | "command";
	token: string;
}

type Token =
	| { type: "operator"; value: string }
	| { type: "word"; value: string; quoted: boolean };

interface ScanResult {
	tokens: Token[];
	embeddedCommands: string[];
}

function commandBasename(word: string): string {
	const slashIndex = word.lastIndexOf("/");
	return slashIndex >= 0 ? word.slice(slashIndex + 1) : word;
}

function isAssignmentWord(word: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

function isRedirectOperator(operator: string): boolean {
	return /^(?:\d*(?:<<-?|<<<|<>|>>?|>&|<&|>\|)|&>>?)$/.test(operator);
}

function findArithmeticEnd(source: string, startIndex: number): number {
	// startIndex points at the first '(' of "(("
	let index = startIndex + 2;
	let parenDepth = 0;

	while (index < source.length) {
		const ch = source[index];

		if (ch === "\\" && index + 1 < source.length) {
			index += 2;
			continue;
		}
		if (ch === "'") {
			index += 1;
			while (index < source.length && source[index] !== "'") index += 1;
			if (index < source.length) index += 1;
			continue;
		}
		if (ch === "$") {
			if (source[index + 1] === "'") {
				index += 2;
				while (index < source.length) {
					if (source[index] === "\\" && index + 1 < source.length) {
						index += 2;
						continue;
					}
					if (source[index] === "'") {
						index += 1;
						break;
					}
					index += 1;
				}
				continue;
			}
			if (source.slice(index, index + 3) === "$((") {
				const nestedEnd = findArithmeticEnd(source, index + 1);
				if (nestedEnd > index) {
					index = nestedEnd;
					continue;
				}
			}
		}
		if (ch === '"') {
			index += 1;
			while (index < source.length) {
				if (source[index] === "\\" && index + 1 < source.length) {
					index += 2;
					continue;
				}
				if (source[index] === '"') {
					index += 1;
					break;
				}
				index += 1;
			}
			continue;
		}
		if (ch === "(") {
			parenDepth += 1;
			index += 1;
			continue;
		}
		if (ch === ")") {
			if (parenDepth === 0) {
				if (source[index + 1] === ")") {
					return index + 2;
				}
				// Outer '(' closed by a single ')': this is nested subshells like `((cmd) &)`, not arithmetic.
				return -1;
			}
			parenDepth -= 1;
			index += 1;
			continue;
		}

		index += 1;
	}

	return -1;
}

function scanBacktick(
	source: string,
	startIndex: number,
	inDoubleQuote: boolean,
): { inner: string; nextIndex: number } {
	// startIndex points at opening '`'
	let index = startIndex + 1;
	let inner = "";

	while (index < source.length) {
		const ch = source[index];
		if (ch === "\\" && index + 1 < source.length) {
			const next = source[index + 1];
			if (next === "$" || next === "`" || next === "\\" || (inDoubleQuote && next === '"')) {
				inner += next;
			} else {
				inner += ch + next;
			}
			index += 2;
			continue;
		}
		if (ch === "`") {
			return { inner, nextIndex: index + 1 };
		}
		inner += ch;
		index += 1;
	}

	return { inner, nextIndex: index };
}

function scanParenGroup(
	source: string,
	startIndex: number,
): { inner: string; nextIndex: number } {
	// startIndex points at opening '(' of $(...), <(...), >(...)
	let index = startIndex + 1;
	let depth = 1;
	let quote: "single" | "double" | "ansi" | null = null;
	let atTokenStart = true;

	while (index < source.length) {
		const ch = source[index];

		if (quote === "single") {
			if (ch === "'") quote = null;
			index += 1;
			continue;
		}
		if (quote === "ansi") {
			if (ch === "\\" && index + 1 < source.length) {
				index += 2;
				continue;
			}
			if (ch === "'") quote = null;
			index += 1;
			continue;
		}
		if (quote === "double") {
			if (ch === "\\" && index + 1 < source.length) {
				index += 2;
				continue;
			}
			if (ch === '"') {
				quote = null;
				index += 1;
				continue;
			}
			if (ch === "$" && source[index + 1] === "(") {
				const nested = scanParenGroup(source, index + 1);
				index = nested.nextIndex;
				continue;
			}
			if (ch === "`") {
				const nested = scanBacktick(source, index, true);
				index = nested.nextIndex;
				continue;
			}
			index += 1;
			continue;
		}

		if (ch === "\\" && index + 1 < source.length) {
			index += 2;
			atTokenStart = false;
			continue;
		}
		if (ch === "#" && atTokenStart) {
			while (index < source.length && source[index] !== "\n") index += 1;
			atTokenStart = true;
			continue;
		}
		if (ch === "'") {
			quote = "single";
			atTokenStart = false;
			index += 1;
			continue;
		}
		if (ch === "$" && source[index + 1] === "'") {
			quote = "ansi";
			atTokenStart = false;
			index += 2;
			continue;
		}
		if (ch === '"') {
			quote = "double";
			atTokenStart = false;
			index += 1;
			continue;
		}
		if (ch === "`") {
			const nested = scanBacktick(source, index, false);
			index = nested.nextIndex;
			atTokenStart = false;
			continue;
		}
		if (ch === "(") {
			depth += 1;
			atTokenStart = true;
			index += 1;
			continue;
		}
		if (ch === ")") {
			depth -= 1;
			if (depth === 0) {
				return {
					inner: source.slice(startIndex + 1, index),
					nextIndex: index + 1,
				};
			}
			atTokenStart = false;
			index += 1;
			continue;
		}

		atTokenStart = /[ \t\r\n;|&()]/.test(ch);
		index += 1;
	}

	return {
		inner: source.slice(startIndex + 1),
		nextIndex: index,
	};
}

function scanBraceExpansion(
	source: string,
	startIndex: number,
	embeddedCommands: string[],
): number {
	// startIndex points at '{' of ${...}
	let index = startIndex + 1;
	let depth = 1;

	while (index < source.length) {
		const ch = source[index];
		if (ch === "\\" && index + 1 < source.length) {
			index += 2;
			continue;
		}
		if (ch === "'") {
			index += 1;
			while (index < source.length && source[index] !== "'") index += 1;
			if (index < source.length) index += 1;
			continue;
		}
		if (ch === "$" && source[index + 1] === "'") {
			index += 2;
			while (index < source.length) {
				if (source[index] === "\\" && index + 1 < source.length) {
					index += 2;
					continue;
				}
				if (source[index] === "'") {
					index += 1;
					break;
				}
				index += 1;
			}
			continue;
		}
		if (ch === '"') {
			index += 1;
			while (index < source.length) {
				if (source[index] === "\\" && index + 1 < source.length) {
					index += 2;
					continue;
				}
				if (source[index] === '"') {
					index += 1;
					break;
				}
				if (source[index] === "$" && source[index + 1] === "(") {
					if (source[index + 2] === "(") {
						const end = findArithmeticEnd(source, index + 1);
						if (end > index) {
							index = end;
							continue;
						}
					}
					const nested = scanParenGroup(source, index + 1);
					embeddedCommands.push(nested.inner);
					index = nested.nextIndex;
					continue;
				}
				if (source[index] === "`") {
					const nested = scanBacktick(source, index, true);
					embeddedCommands.push(nested.inner);
					index = nested.nextIndex;
					continue;
				}
				index += 1;
			}
			continue;
		}
		if (ch === "$" && source[index + 1] === "(") {
			if (source[index + 2] === "(") {
				const end = findArithmeticEnd(source, index + 1);
				if (end > index) {
					index = end;
					continue;
				}
			}
			const nested = scanParenGroup(source, index + 1);
			embeddedCommands.push(nested.inner);
			index = nested.nextIndex;
			continue;
		}
		if (ch === "`") {
			const nested = scanBacktick(source, index, false);
			embeddedCommands.push(nested.inner);
			index = nested.nextIndex;
			continue;
		}
		if (ch === "{") {
			depth += 1;
			index += 1;
			continue;
		}
		if (ch === "}") {
			depth -= 1;
			index += 1;
			if (depth === 0) return index;
			continue;
		}
		index += 1;
	}

	return index;
}

function matchOperatorAt(source: string, index: number): string | null {
	const rest = source.slice(index);

	// Process substitution `<(` and `>(` are handled as word parts, not redirection operators.
	if (rest.startsWith("<(") || rest.startsWith(">(")) return null;

	// Optional file descriptor prefix followed by redirection operator.
	const fdRedirect = /^\d+(?:<<-|<<<|<<|<>|>>|>&|<&|>\||>|<)/.exec(rest);
	if (fdRedirect) return fdRedirect[0];

	// Longest multi-character operators first.
	for (const op of [
		";;&",
		"<<-",
		"<<<",
		"&>>",
		";;",
		";&",
		"&&",
		"||",
		"|&",
		"&>",
		"<<",
		">>",
		"<>",
		">&",
		"<&",
		">|",
	]) {
		if (rest.startsWith(op)) return op;
	}

	const ch = source[index];
	if (ch === ";" || ch === "&" || ch === "|" || ch === "<" || ch === ">" || ch === "(" || ch === ")") {
		return ch;
	}

	return null;
}

function scanShellTokens(command: string): ScanResult {
	const tokens: Token[] = [];
	const embeddedCommands: string[] = [];
	const pendingHeredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];
	let awaitingHeredocDelimiter: { stripTabs: boolean } | null = null;
	let index = 0;

	while (index < command.length) {
		const ch = command[index];

		// Line continuation outside quotes
		if (ch === "\\" && command[index + 1] === "\n") {
			index += 2;
			continue;
		}

		// Horizontal whitespace
		if (ch === " " || ch === "\t" || ch === "\r") {
			index += 1;
			continue;
		}

		// Comment starting at token boundary
		if (ch === "#") {
			while (index < command.length && command[index] !== "\n") index += 1;
			continue;
		}

		// Newline (also consumes pending heredoc bodies)
		if (ch === "\n") {
			tokens.push({ type: "operator", value: "\n" });
			index += 1;

			for (const doc of pendingHeredocs.splice(0)) {
				while (index < command.length) {
					const nextNewline = command.indexOf("\n", index);
					const lineEnd = nextNewline < 0 ? command.length : nextNewline;
					const line = command.slice(index, lineEnd);
					index = nextNewline < 0 ? command.length : nextNewline + 1;
					const comparable = doc.stripTabs ? line.replace(/^\t+/, "") : line;
					if (comparable === doc.delimiter) break;
				}
			}
			continue;
		}

		// Arithmetic command `(( ... ))`
		if (ch === "(" && command[index + 1] === "(") {
			const arithmeticEnd = findArithmeticEnd(command, index);
			if (arithmeticEnd > index) {
				tokens.push({ type: "word", value: "((arithmetic))", quoted: false });
				index = arithmeticEnd;
				continue;
			}
		}

		// Operators
		const op = matchOperatorAt(command, index);
		if (op !== null) {
			tokens.push({ type: "operator", value: op });
			if (/^\d*<<-?$/.test(op)) {
				awaitingHeredocDelimiter = { stripTabs: op.endsWith("-") };
			}
			index += op.length;
			continue;
		}

		// Word (may contain mixed unquoted text, quotes, escapes, expansions)
		let word = "";
		let quoted = false;

		while (index < command.length) {
			const cur = command[index];

			if (cur === " " || cur === "\t" || cur === "\r" || cur === "\n") break;

			// Process substitution `<(...)` / `>(...)`
			if ((cur === "<" || cur === ">") && command[index + 1] === "(") {
				const group = scanParenGroup(command, index + 1);
				embeddedCommands.push(group.inner);
				word += command.slice(index, group.nextIndex);
				index = group.nextIndex;
				continue;
			}

			if (cur === ";" || cur === "&" || cur === "|" || cur === "<" || cur === ">" || cur === "(" || cur === ")") {
				break;
			}

			if (cur === "\\" && index + 1 < command.length) {
				if (command[index + 1] === "\n") {
					index += 2;
					continue;
				}
				quoted = true;
				word += command[index + 1];
				index += 2;
				continue;
			}

			if (cur === "'") {
				quoted = true;
				index += 1;
				const start = index;
				while (index < command.length && command[index] !== "'") index += 1;
				word += command.slice(start, index);
				if (index < command.length) index += 1;
				continue;
			}

			if (cur === "$" && command[index + 1] === "'") {
				quoted = true;
				index += 2;
				while (index < command.length) {
					if (command[index] === "\\" && index + 1 < command.length) {
						word += command[index + 1];
						index += 2;
						continue;
					}
					if (command[index] === "'") {
						index += 1;
						break;
					}
					word += command[index];
					index += 1;
				}
				continue;
			}

			if (cur === '"' || (cur === "$" && command[index + 1] === '"')) {
				quoted = true;
				index += cur === "$" ? 2 : 1;
				while (index < command.length) {
					const innerChar = command[index];
					if (innerChar === "\\" && index + 1 < command.length) {
						const escaped = command[index + 1];
						if (escaped === "\n") {
							index += 2;
							continue;
						}
						if (escaped === '"' || escaped === "\\" || escaped === "$" || escaped === "`") {
							word += escaped;
						} else {
							word += "\\" + escaped;
						}
						index += 2;
						continue;
					}
					if (innerChar === '"') {
						index += 1;
						break;
					}
					if (innerChar === "$" && command[index + 1] === "(") {
						if (command[index + 2] === "(") {
							const arithEnd = findArithmeticEnd(command, index + 1);
							if (arithEnd > index) {
								word += command.slice(index, arithEnd);
								index = arithEnd;
								continue;
							}
						}
						const group = scanParenGroup(command, index + 1);
						embeddedCommands.push(group.inner);
						word += command.slice(index, group.nextIndex);
						index = group.nextIndex;
						continue;
					}
					if (innerChar === "$" && command[index + 1] === "{") {
						const end = scanBraceExpansion(command, index + 1, embeddedCommands);
						word += command.slice(index, end);
						index = end;
						continue;
					}
					if (innerChar === "`") {
						const group = scanBacktick(command, index, true);
						embeddedCommands.push(group.inner);
						word += command.slice(index, group.nextIndex);
						index = group.nextIndex;
						continue;
					}
					word += innerChar;
					index += 1;
				}
				continue;
			}

			if (cur === "$" && command[index + 1] === "(") {
				if (command[index + 2] === "(") {
					const arithEnd = findArithmeticEnd(command, index + 1);
					if (arithEnd > index) {
						word += command.slice(index, arithEnd);
						index = arithEnd;
						continue;
					}
				}
				const group = scanParenGroup(command, index + 1);
				embeddedCommands.push(group.inner);
				word += command.slice(index, group.nextIndex);
				index = group.nextIndex;
				continue;
			}

			if (cur === "$" && command[index + 1] === "{") {
				const end = scanBraceExpansion(command, index + 1, embeddedCommands);
				word += command.slice(index, end);
				index = end;
				continue;
			}

			if (cur === "`") {
				const group = scanBacktick(command, index, false);
				embeddedCommands.push(group.inner);
				word += command.slice(index, group.nextIndex);
				index = group.nextIndex;
				continue;
			}

			word += cur;
			index += 1;
		}

		if (awaitingHeredocDelimiter !== null) {
			pendingHeredocs.push({
				delimiter: word,
				stripTabs: awaitingHeredocDelimiter.stripTabs,
			});
			awaitingHeredocDelimiter = null;
		}

		tokens.push({ type: "word", value: word, quoted });
	}

	return { tokens, embeddedCommands };
}

function inspectShellInvocation(args: string[], depth: number): BackgroundDetection | null {
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "--") break;
		if (arg === "-o" || arg === "+o") {
			i += 1;
			continue;
		}
		if (arg.startsWith("--")) continue;
		if (arg.startsWith("-") && arg.length > 1) {
			if (arg.slice(1).includes("c")) {
				const script = args[i + 1];
				if (typeof script === "string") {
					return detectBackgroundExecutionInternal(script, depth + 1);
				}
				return null;
			}
			continue;
		}
		// First positional argument is a script file path, not a `-c` command string.
		break;
	}
	return null;
}

function inspectEvalInvocation(args: string[], depth: number): BackgroundDetection | null {
	let startIndex = 0;
	if (args[0] === "--") startIndex = 1;
	const script = args.slice(startIndex).join(" ").trim();
	if (!script) return null;
	return detectBackgroundExecutionInternal(script, depth + 1);
}

function inspectSimpleCommand(words: Array<{ value: string; quoted: boolean }>, depth: number): BackgroundDetection | null {
	let index = 0;

	while (index < words.length) {
		const { value, quoted } = words[index];

		// Skip leading variable assignments like FOO=1 bar=2 cmd
		if (isAssignmentWord(value)) {
			index += 1;
			continue;
		}

		// Skip unquoted leading shell control keywords (`if`, `then`, `while`, `!`, ...)
		if (!quoted && PREFIX_KEYWORDS.has(value)) {
			index += 1;
			continue;
		}

		// Skip unquoted group braces at command position
		if (!quoted && (value === "{" || value === "}")) {
			index += 1;
			continue;
		}

		const base = commandBasename(value);

		if (BLOCKED_BACKGROUND_COMMANDS.has(base)) {
			return { kind: "command", token: base };
		}

		// Handle wrapper commands (`env`, `sudo`, `command`, `builtin`, `exec`, `time`, `nice`, `ionice`, `stdbuf`)
		const wrapperOptionArgs = COMMAND_WRAPPERS.get(base);
		if (wrapperOptionArgs !== undefined) {
			index += 1;
			while (index < words.length) {
				const next = words[index].value;
				if (next === "--") {
					index += 1;
					break;
				}
				// `command -v` / `command -V` checks availability rather than executing.
				if (base === "command" && /^-[p]*[vV][pvV]*$/.test(next)) {
					return null;
				}
				if (base === "env" && (next === "-S" || next === "--split-string")) {
					const splitTarget = words[index + 1]?.value;
					if (typeof splitTarget === "string") {
						const nested = detectBackgroundExecutionInternal(splitTarget, depth + 1);
						if (nested) return nested;
					}
					index += 2;
					continue;
				}
				if (base === "env" && next.startsWith("--split-string=")) {
					const splitTarget = next.slice("--split-string=".length);
					const nested = detectBackgroundExecutionInternal(splitTarget, depth + 1);
					if (nested) return nested;
					index += 1;
					continue;
				}
				if (wrapperOptionArgs.has(next)) {
					index += 2;
					continue;
				}
				if (next.startsWith("-") && next !== "-") {
					index += 1;
					continue;
				}
				if (base === "env" && isAssignmentWord(next)) {
					index += 1;
					continue;
				}
				break;
			}
			continue;
		}

		// Inspect nested shell invocations such as `sh -c '...'`, `bash -lc '...'`, `eval '...'`
		const remainingArgs = words.slice(index + 1).map((item) => item.value);
		if (SHELL_COMMANDS.has(base)) {
			return inspectShellInvocation(remainingArgs, depth);
		}
		if (base === "eval") {
			return inspectEvalInvocation(remainingArgs, depth);
		}

		// Regular foreground command; arguments are not command invocations.
		return null;
	}

	return null;
}

function detectBackgroundExecutionInternal(command: string, depth: number): BackgroundDetection | null {
	if (depth > MAX_RECURSION_DEPTH) return null;

	const { tokens, embeddedCommands } = scanShellTokens(command);

	// 1. Check for any standalone background operator `&`.
	for (const token of tokens) {
		if (token.type === "operator" && token.value === "&") {
			return { kind: "operator", token: "&" };
		}
	}

	// 2. Walk tokens, segmenting simple commands while respecting redirections and `case` patterns.
	let currentWords: Array<{ value: string; quoted: boolean }> = [];
	let redirectTarget = false;
	const caseStack: Array<"awaiting_in" | "in_pattern" | "in_body"> = [];

	const flushCommand = (): BackgroundDetection | null => {
		if (currentWords.length === 0) return null;
		const words = currentWords;
		currentWords = [];
		return inspectSimpleCommand(words, depth);
	};

	for (const token of tokens) {
		if (token.type === "operator") {
			if (isRedirectOperator(token.value)) {
				redirectTarget = true;
				continue;
			}

			const detected = flushCommand();
			if (detected) return detected;
			redirectTarget = false;

			const topCase = caseStack[caseStack.length - 1];
			if (topCase === "in_pattern" && token.value === ")") {
				caseStack[caseStack.length - 1] = "in_body";
			} else if (
				topCase === "in_body" &&
				(token.value === ";;" || token.value === ";&" || token.value === ";;&")
			) {
				caseStack[caseStack.length - 1] = "in_pattern";
			}
			continue;
		}

		if (redirectTarget) {
			redirectTarget = false;
			continue;
		}

		const topCase = caseStack[caseStack.length - 1];
		if (topCase === "awaiting_in") {
			if (!token.quoted && token.value === "in") {
				caseStack[caseStack.length - 1] = "in_pattern";
			}
			continue;
		}
		if (topCase === "in_pattern") {
			if (!token.quoted && token.value === "esac") {
				caseStack.pop();
			}
			continue;
		}

		if (currentWords.length === 0 && !token.quoted) {
			if (token.value === "case") {
				caseStack.push("awaiting_in");
				continue;
			}
			if (token.value === "esac" && caseStack.length > 0) {
				caseStack.pop();
				continue;
			}
		}

		currentWords.push({ value: token.value, quoted: token.quoted });
	}

	const trailingDetected = flushCommand();
	if (trailingDetected) return trailingDetected;

	// 3. Recursively inspect command substitutions `$(...)`, backticks, and process substitutions.
	for (const embedded of embeddedCommands) {
		const detected = detectBackgroundExecutionInternal(embedded, depth + 1);
		if (detected) return detected;
	}

	return null;
}

export function detectBackgroundExecution(command: string): BackgroundDetection | null {
	return detectBackgroundExecutionInternal(command, 0);
}

export function buildBackgroundBlockReason(detection: BackgroundDetection): string {
	const detail =
		detection.kind === "operator"
			? `shell background operator '${detection.token}'`
			: `background/detached command '${detection.token}'`;
	return (
		`Bash command NOT executed: ${detail} is not allowed. ` +
		"Do not run any background commands, and do not try to work around the Bash timeout or this restriction. " +
		"Run commands synchronously in the foreground instead. " +
		"If a command takes too long, times out, or requires background execution, stop and report the problem directly to the user."
	);
}

export default function disableBackgroundExtension(pi: ExtensionAPI) {
	pi.on("before_agent_start", (event) => {
		if (event.systemPrompt.includes(BASH_BACKGROUND_GUIDANCE)) return undefined;
		return { systemPrompt: `${event.systemPrompt}\n\n${BASH_BACKGROUND_GUIDANCE}` };
	});

	pi.on("tool_call", (event) => {
		if (event.toolName !== "bash") return undefined;
		const input = event.input as { command?: unknown };
		if (typeof input.command !== "string") return undefined;

		const detection = detectBackgroundExecution(input.command);
		if (detection) {
			return {
				block: true,
				reason: buildBackgroundBlockReason(detection),
			};
		}
		return undefined;
	});
}

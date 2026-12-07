import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";

const SECTION_NAME = "tool_call_transport_notice";
const STATE_ENTRY_TYPE = "antigravity-gemini-idle-timeout";
const STATUS_KEY = "antigravity-gemini-idle-timeout";
const COMMAND_NAME = "gemini-idle-notice";
const COMMAND_ARGS = ["on", "off", "status"] as const;

export const GEMINI_IDLE_TIMEOUT_NOTICE = [
	"Runtime transport note (informational):",
	"- Tool-call arguments are buffered upstream and delivered all at once only after the entire tool call is generated, rather than streamed incrementally.",
	"- While a single large tool call is being constructed, zero bytes are transmitted on the response stream.",
	"- The outbound network relay enforces a 60-second idle timeout and closes the connection if no bytes arrive for 60 seconds, which aborts the current turn.",
	"- Use your own judgment when preparing potentially large tool calls (such as large file writes, broad edits, or long inline scripts): if generating the arguments for a single call could approach 60 seconds, consider splitting the work across multiple smaller tool calls.",
].join("\n");

const WRAPPED_NOTICE = `<${SECTION_NAME}>\n${GEMINI_IDLE_TIMEOUT_NOTICE}\n</${SECTION_NAME}>`;

type ModelFamily = "gemini" | "claude" | "gpt-oss";

function familyOf(id: string): ModelFamily | undefined {
	const normalized = id.trim().toLowerCase();
	if (normalized.startsWith("claude-")) return "claude";
	if (normalized.startsWith("gpt-oss-")) return "gpt-oss";
	if (normalized.startsWith("gemini-")) return "gemini";
	return undefined;
}

type ModelLike = { provider?: string; id?: string } | undefined;

export function isAntigravityGeminiModel(
	model: ModelLike,
	runtimeModelOverride = process.env.ANTIGRAVITY_RUNTIME_MODEL,
): boolean {
	if (!model || model.provider !== "antigravity" || !model.id) return false;
	const runtimeFamily = runtimeModelOverride ? familyOf(runtimeModelOverride) : undefined;
	const family = runtimeFamily ?? familyOf(model.id);
	return family === "gemini";
}

function readSessionEnabled(ctx: ExtensionContext): boolean {
	let enabled = true;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== STATE_ENTRY_TYPE) continue;
		const data = entry.data as { enabled?: unknown } | undefined;
		if (typeof data?.enabled === "boolean") {
			enabled = data.enabled;
		}
	}
	return enabled;
}

export default function antigravityGeminiIdleTimeoutExtension(pi: ExtensionAPI) {
	let enabled = true;

	function renderStatus(ctx: ExtensionContext, model: ModelLike = ctx.model): void {
		if (!ctx.hasUI) return;
		if (!isAntigravityGeminiModel(model)) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const label = ctx.ui.theme.fg(enabled ? "accent" : "muted", "Gemini 60s idle notice:");
		const state = enabled ? ctx.ui.theme.fg("success", "on") : ctx.ui.theme.fg("warning", "off");
		ctx.ui.setStatus(STATUS_KEY, `${label} ${state}`);
	}

	function restoreState(ctx: ExtensionContext): void {
		enabled = readSessionEnabled(ctx);
		renderStatus(ctx);
	}

	pi.on("session_start", (_event, ctx) => {
		restoreState(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		restoreState(ctx);
	});

	pi.on("model_select", (event, ctx) => {
		renderStatus(ctx, event.model);
	});

	pi.on("session_shutdown", () => {
		enabled = true;
	});

	pi.registerCommand(COMMAND_NAME, {
		description: "Toggle or inspect the session-scoped Antigravity Gemini 60s idle-timeout notice (on|off|status)",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const normalized = prefix.trim().toLowerCase();
			const items = COMMAND_ARGS.filter((arg) => arg.startsWith(normalized)).map((arg) => ({
				value: arg,
				label: arg,
			}));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			let changed = false;

			if (arg === "on") {
				changed = !enabled;
				enabled = true;
			} else if (arg === "off") {
				changed = enabled;
				enabled = false;
			} else if (arg === "" || arg === "toggle") {
				enabled = !enabled;
				changed = true;
			} else if (arg !== "status") {
				ctx.ui.notify(`Usage: /${COMMAND_NAME} [on|off|status]`, "warning");
				return;
			}

			if (changed) {
				pi.appendEntry(STATE_ENTRY_TYPE, { enabled });
			}
			renderStatus(ctx);

			const appliesNow = isAntigravityGeminiModel(ctx.model);
			const suffix = appliesNow ? "" : " (inactive on current model)";
			ctx.ui.notify(`Gemini 60s idle notice: ${enabled ? "on" : "off"}${suffix}`, "info");
		},
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!enabled || !isAntigravityGeminiModel(ctx.model)) {
			delete event.systemPromptOptions.sections[SECTION_NAME];
			return undefined;
		}

		if (event.systemPromptOptions.forceSystemPrompt === undefined) {
			event.systemPromptOptions.sections[SECTION_NAME] = GEMINI_IDLE_TIMEOUT_NOTICE;
			return undefined;
		}

		if (event.systemPrompt.includes(GEMINI_IDLE_TIMEOUT_NOTICE)) return undefined;
		return { systemPrompt: `${event.systemPrompt}\n\n${WRAPPED_NOTICE}` };
	});
}

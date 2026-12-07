import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SECTION_NAME = "tool_call_transport_notice";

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

export function isAntigravityGeminiModel(
	model: { provider?: string; id?: string } | undefined,
	runtimeModelOverride = process.env.ANTIGRAVITY_RUNTIME_MODEL,
): boolean {
	if (!model || model.provider !== "antigravity" || !model.id) return false;
	const runtimeFamily = runtimeModelOverride ? familyOf(runtimeModelOverride) : undefined;
	const family = runtimeFamily ?? familyOf(model.id);
	return family === "gemini";
}

export default function antigravityGeminiIdleTimeoutExtension(pi: ExtensionAPI) {
	pi.on("before_agent_start", (event, ctx) => {
		if (!isAntigravityGeminiModel(ctx.model)) {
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

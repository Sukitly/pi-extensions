import type { ExtensionAPI, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";

const RECOVERY_MESSAGE_TYPE = "antigravity-gemini-idle-timeout-recovery";

export const IDLE_TIMEOUT_MIN_DURATION_MS = 45_000;
export const MAX_CONSECUTIVE_RECOVERIES = 2;

export const GEMINI_TIMEOUT_RECOVERY_PROMPT = [
	"An attempted response right before this message disconnected due to a 60-second HTTP idle timeout and was dropped from the conversation history (so it is not visible in your context), likely while constructing a large tool call.",
	"Tool-call arguments are sent all at once after generation finishes, so very large single tool calls can hit the 60-second idle timeout.",
	"Continue from the current conversation state using smaller, incremental tool calls instead of one large tool call.",
].join("\n");

const EXCLUDED_ERROR_PATTERN =
	/quota reached|no capacity|disabled in this account|invalid relay key|unauthenticated|permission denied|\b(?:401|403|429|503)\b/i;

const TIMEOUT_OR_DISCONNECT_PATTERN =
	/\b502\b|bad gateway|terminated|UND_ERR_SOCKET|fetch failed|no response headers within|ECONNRESET|socket hang up|timed?\s*out/i;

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

type AssistantErrorLike = {
	role?: string;
	provider?: string;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	durationMs?: number;
};

export function isLikelyIdleTimeoutError(
	message: AssistantErrorLike,
	elapsedMs?: number,
	runtimeModelOverride = process.env.ANTIGRAVITY_RUNTIME_MODEL,
): boolean {
	if (message.role !== "assistant" || message.stopReason !== "error") return false;
	if (!isAntigravityGeminiModel({ provider: message.provider, id: message.model }, runtimeModelOverride)) {
		return false;
	}
	const errorMessage = message.errorMessage?.trim();
	if (!errorMessage) return false;
	if (EXCLUDED_ERROR_PATTERN.test(errorMessage)) return false;
	if (!TIMEOUT_OR_DISCONNECT_PATTERN.test(errorMessage)) return false;

	const duration =
		typeof message.durationMs === "number" && Number.isFinite(message.durationMs)
			? message.durationMs
			: elapsedMs;
	if (typeof duration !== "number" || !Number.isFinite(duration)) return false;
	return duration >= IDLE_TIMEOUT_MIN_DURATION_MS;
}

type PendingRecovery = {
	failedEntryId: string;
};

export default function antigravityGeminiIdleTimeoutExtension(pi: ExtensionAPI) {
	let turnStartMs: number | null = null;
	let consecutiveRecoveries = 0;
	let pendingRecovery: PendingRecovery | null = null;

	function resetRunState(): void {
		turnStartMs = null;
		consecutiveRecoveries = 0;
		pendingRecovery = null;
	}

	pi.on("session_start", resetRunState);
	pi.on("session_tree", resetRunState);
	pi.on("session_shutdown", resetRunState);
	pi.on("before_agent_start", resetRunState);

	pi.on("turn_start", () => {
		turnStartMs = Date.now();
	});

	pi.on("turn_end", (event, ctx) => {
		const elapsedMs = turnStartMs !== null ? Date.now() - turnStartMs : undefined;
		turnStartMs = null;

		if (event.outcome !== "error") {
			consecutiveRecoveries = 0;
			pendingRecovery = null;
			return undefined;
		}

		const message = event.message as AssistantErrorLike;
		const candidate: AssistantErrorLike = {
			...message,
			provider: message.provider ?? ctx.model?.provider,
			model: message.model ?? ctx.model?.id,
		};

		if (!isLikelyIdleTimeoutError(candidate, elapsedMs)) {
			pendingRecovery = null;
			return undefined;
		}

		if (consecutiveRecoveries >= MAX_CONSECUTIVE_RECOVERIES) {
			pendingRecovery = null;
			if (ctx.hasUI) {
				ctx.ui.notify(
					`Gemini 60s idle recovery paused after ${MAX_CONSECUTIVE_RECOVERIES} consecutive attempts.`,
					"warning",
				);
			}
			return undefined;
		}

		consecutiveRecoveries += 1;
		pendingRecovery = { failedEntryId: event.messageEntryId };

		const recoveryDraft: SessionBoundaryDraft = {
			type: "custom_message",
			customType: RECOVERY_MESSAGE_TYPE,
			content: GEMINI_TIMEOUT_RECOVERY_PROMPT,
			display: true,
			details: {
				attempt: consecutiveRecoveries,
				maxAttempts: MAX_CONSECUTIVE_RECOVERIES,
				elapsedMs: message.durationMs ?? elapsedMs,
			},
		};

		return {
			entries: [...event.entries, recoveryDraft],
		};
	});

	pi.on("agent_before_settle", (event) => {
		const recovery = pendingRecovery;
		pendingRecovery = null;

		if (!recovery || event.outcome !== "error") {
			return undefined;
		}

		const entries: SessionBoundaryDraft[] = [...event.entries];
		const stillProjected = event.context.contextEntries.some(
			(entry) => entry.sourceEntry.id === recovery.failedEntryId,
		);
		if (stillProjected) {
			entries.push({
				type: "context_edit",
				targetId: recovery.failedEntryId,
				replacement: null,
			});
		}

		return {
			entries,
			continue: true,
		};
	});

	pi.on("agent_settled", (event) => {
		turnStartMs = null;
		pendingRecovery = null;
		if (event.aborted) {
			consecutiveRecoveries = 0;
		}
	});
}

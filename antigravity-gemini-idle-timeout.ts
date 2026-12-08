import type { ExtensionAPI, ExtensionContext, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";

const STATE_ENTRY_TYPE = "antigravity-gemini-idle-timeout";
const RECOVERY_MESSAGE_TYPE = "antigravity-gemini-idle-timeout-recovery";
const STATUS_KEY = "antigravity-gemini-idle-timeout";
const COMMAND_NAME = "gemini-idle-notice";
const COMMAND_ARGS = ["on", "off", "status"] as const;

export const IDLE_TIMEOUT_MIN_DURATION_MS = 45_000;
export const MAX_CONSECUTIVE_RECOVERIES = 2;

export const GEMINI_TIMEOUT_RECOVERY_PROMPT = [
	"The previous response disconnected due to a 60-second HTTP idle timeout, likely while constructing a large tool call.",
	"Tool-call arguments are sent all at once after generation finishes, so very large single tool calls can hit the 60-second idle timeout.",
	"Continue the task using smaller, incremental tool calls instead of one large tool call.",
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

type PendingRecovery = {
	failedEntryId: string;
};

export default function antigravityGeminiIdleTimeoutExtension(pi: ExtensionAPI) {
	let enabled = true;
	let turnStartMs: number | null = null;
	let consecutiveRecoveries = 0;
	let pendingRecovery: PendingRecovery | null = null;

	function resetRunState(): void {
		turnStartMs = null;
		consecutiveRecoveries = 0;
		pendingRecovery = null;
	}

	function renderStatus(ctx: ExtensionContext, model: ModelLike = ctx.model): void {
		if (!ctx.hasUI) return;
		if (!isAntigravityGeminiModel(model)) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const label = ctx.ui.theme.fg(enabled ? "accent" : "muted", "Gemini 60s recovery:");
		const state = enabled ? ctx.ui.theme.fg("success", "on") : ctx.ui.theme.fg("warning", "off");
		ctx.ui.setStatus(STATUS_KEY, `${label} ${state}`);
	}

	function restoreState(ctx: ExtensionContext): void {
		enabled = readSessionEnabled(ctx);
		resetRunState();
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
		resetRunState();
	});

	pi.on("before_agent_start", () => {
		resetRunState();
	});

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

		if (!enabled) {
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

		if (!enabled || !recovery || event.outcome !== "error") {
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

	pi.registerCommand(COMMAND_NAME, {
		description: "Toggle or inspect session-scoped Antigravity Gemini 60s idle-timeout recovery (on|off|status)",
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
				if (!enabled) pendingRecovery = null;
			}
			renderStatus(ctx);

			const appliesNow = isAntigravityGeminiModel(ctx.model);
			const suffix = appliesNow ? "" : " (inactive on current model)";
			ctx.ui.notify(`Gemini 60s recovery: ${enabled ? "on" : "off"}${suffix}`, "info");
		},
	});
}

// OpenDesign-specific auth and usage adapters; catalog/UI/lifecycle are shared
// with Command Code. Credentials and streaming remain Pi-native.
import { readStoredCredential, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { createProvider, envApiKeyAuth, openAICompletionsApi, type Provider } from "@earendil-works/pi-ai/compat";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { buildChatCatalogIndex, matchGatewayModel, type ChatCatalogIndex } from "../../provider-shared/catalog.ts";
import { buildUsageWidgetLine } from "../../provider-shared/widget.ts";
import { registerUsage } from "../../provider-shared/usage-lifecycle.ts";
import { openDesignAccountAuth } from "./auth.ts";
import { fetchUsage, windowLabel, type OpenDesignUsage } from "./usage.ts";

export const PROVIDER_ID = "open-design";
export const BASE_URL = "https://amr-link.open-design.ai/v1";
// OpenDesign /models limits differ from the upstream DeepSeek catalog.
function deepSeek(maxTokens: number, ...input: ("text" | "image")[]) {
  return { contextWindow: 1_048_000, maxTokens, input, reasoning: true };
}

export const MODEL_IDS = [
  ["deepseek-v4.1-flash", "DeepSeek V4.1 Flash", deepSeek(128_000, "text", "image")],
  ["deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash 1214", deepSeek(32_000, "text", "image")],
  ["deepseek-v4.1-flash-eco", "DeepSeek V4.1 Flash Eco", deepSeek(128_000, "text")],
  ["deepseek-v4.1-flash-eco-1214", "DeepSeek V4.1 Flash Eco 1214", deepSeek(128_000, "text")],
  ["deepseek-v4-pro", "DeepSeek V4 Pro", deepSeek(128_000, "text")],
  ["deepseek-v4-flash", "DeepSeek V4 Flash", deepSeek(32_000, "text")],
  ["deepseek-v4-flash-vision-exp", "DeepSeek V4 Flash Vision Exp", deepSeek(32_000, "text", "image")],
  ["minimax-m3.1-flash", "MiniMax M3.1 Flash"],
  ["glm-5.3-flash", "GLM-5.3 Flash"],
  ["gpt-6-luna", "GPT-6 Luna", { reasoning: true }],
  ["grok-4.5", "Grok 4.5"],
  ["grok-4.6", "Grok 4.6"],
  ["grok-4.7", "Grok 4.7"],
  ["qwen3.7-max", "Qwen 3.7 Max"],
  ["qwen4-max", "Qwen 4 Max"],
] as const;

export function buildOpenDesignProvider(index?: ChatCatalogIndex): Provider {
  const catalog = index ?? buildChatCatalogIndex(getBuiltinProviders().flatMap((provider) => getBuiltinModels(provider)));
  const models = MODEL_IDS.map(([id, name, overrides]) => {
    const { model } = matchGatewayModel(
      { id, name, supported_endpoints: ["/chat/completions"] }, catalog, { provider: PROVIDER_ID, baseUrl: BASE_URL },
    )!;
    return { ...model, ...overrides };
  });
  return createProvider({
    id: PROVIDER_ID,
    name: "OpenDesign",
    baseUrl: BASE_URL,
    auth: { apiKey: envApiKeyAuth("OpenDesign API key", ["OPEN_DESIGN_API_KEY"]), oauth: openDesignAccountAuth },
    models,
    api: { "openai-completions": openAICompletionsApi() },
  });
}

export const WIDGET_ID = "open-design-usage";
export function storedControlKey(): string | undefined {
  const credential = readStoredCredential(PROVIDER_ID);
  return credential?.type === "oauth" && typeof credential.controlKey === "string" && credential.controlKey
    ? credential.controlKey : undefined;
}
export function widgetLine(usage: OpenDesignUsage, theme: Theme, now = Date.now()): string {
  return buildUsageWidgetLine(usage.windows.map((w) => ({
    window: { used: Number(w.used), cap: Number(w.limit), resetAt: w.resetAt },
    label: windowLabel(w.durationSeconds), seconds: w.durationSeconds,
  })), theme, now);
}
export default function (pi: ExtensionAPI): void {
  pi.registerProvider(buildOpenDesignProvider());
  registerUsage(pi, {
    provider: PROVIDER_ID,
    widgetId: WIDGET_ID,
    missingCredential: "No OpenDesign account credential. Run /login open-design and choose account login; API keys do not expose usage.",
    resolveKey: async () => storedControlKey(),
    credentialIdentity: storedControlKey,
    fetchUsage,
    widgetLine,
  });
}

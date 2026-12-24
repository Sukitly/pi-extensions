import type { Theme } from "@earendil-works/pi-coding-agent";

export interface UsageWindow {
  used: number | undefined;
  cap: number | undefined;
  resetAt: number | undefined;
}
export interface WidgetWindow {
  window: UsageWindow;
  label: string;
  seconds: number;
}

const DAY_SECONDS = 86400;

function pad2(n: number): string {
	return n.toString().padStart(2, "0");
}

function formatResetTime(resetAt: number | undefined, windowSeconds: number): string {
	if (resetAt === undefined || !Number.isFinite(resetAt)) return "";
	const d = new Date(resetAt);
	const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
	if (windowSeconds < DAY_SECONDS) return time;
	if (windowSeconds >= 14 * DAY_SECONDS) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${time}`;
	const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
	return `${days[d.getDay()]} ${time}`;
}

function allocateCells(parts: number[], width: number): number[] {
	const exact = parts.map(pct => pct * width / 100);
	const cells = exact.map(Math.floor);
	const left = width - cells.reduce((sum, count) => sum + count, 0);
	// Stable sorting breaks equal remainders in display order.
	const order = exact.map((value, i) => ({ i, remainder: value - cells[i] }))
		.sort((a, b) => b.remainder - a.remainder);
	for (const { i } of order.slice(0, left)) cells[i]++;
	return cells;
}

export function renderBar(pct: number, diff: number, theme: Theme): string {
	const width = 10;
	const used = Math.max(0, Math.min(100, pct));
	const expected = Math.max(0, Math.min(100, used - diff));
	const [normal, deltaCells, remaining] = allocateCells([
		Math.min(used, expected),
		Math.abs(used - expected),
		100 - Math.max(used, expected),
	], width);
	const delta = (diff > 0 ? "▒" : "░").repeat(deltaCells);
	const color = diff > 0 ? "mdCode" : "toolDiffAdded";
	return theme.fg("dim", "[" + "▓".repeat(normal))
		+ (delta ? theme.fg(color, delta) : "")
		+ (remaining > 0 ? theme.fg("border", "░".repeat(remaining)) : "")
		+ theme.fg("dim", "]");
}

export function renderWindow(window: UsageWindow, label: string, seconds: number, theme: Theme, now: number): string | undefined {
	if (window.used === undefined || window.cap === undefined || window.cap <= 0) return undefined;
	const pct = Math.max(0, Math.min(100, window.used / window.cap * 100));
	const resetTime = formatResetTime(window.resetAt, seconds);
	let diff = 0;
	let pace = "";
	if (seconds > 0 && window.resetAt !== undefined && Number.isFinite(window.resetAt)) {
		const elapsed = now - (window.resetAt - seconds * 1000);
		const expectedPct = Math.min(100, Math.max(0, elapsed / (seconds * 1000) * 100));
		diff = pct - expectedPct;
		if (seconds >= DAY_SECONDS) {
			const value = Math.abs(diff).toFixed(1);
			pace = " " + (diff > 0 ? theme.fg("mdCode", `▲${value}%`) : theme.fg("toolDiffAdded", `▼${value}%`));
		}
	}
	return theme.fg("dim", `${label}: `) + renderBar(pct, diff, theme)
		+ theme.fg("dim", ` ${pct.toFixed(0)}%${resetTime ? ` ~ ${resetTime}` : ""}`) + pace;
}

export function buildUsageWidgetLine(windows: WidgetWindow[], theme: Theme, now = Date.now(), trailing: string[] = []): string {
  const parts = windows.map(({ window, label, seconds }) => renderWindow(window, label, seconds, theme, now))
    .filter((part): part is string => part !== undefined);
  parts.push(...trailing.map((part) => theme.fg("dim", part)));
  return parts.join(theme.fg("dim", " • ")) || theme.fg("dim", "No usage data");
}

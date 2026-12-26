// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
// Pure rendering of the Discord Rich Presence payload from aggregated omp sessions.
import type { DiscordActivity } from "./discord";

export type TokenCountMode = "session" | "total" | "context" | "off";

export interface PresenceSettings {
	enabled: boolean;
	clientId: string;
	appName: string;
	showProject: boolean;
	showModel: boolean;
	showTokens: boolean;
	showEffort: boolean;
	showButtons: boolean;
	showFiles: boolean;
	/** Show a shortened model name (e.g. "DeepSeek v4.1 Flash" instead of "DeepSeek-v4-1-flash-1214"). */
	shortModel: boolean;
	largeImage: string;
}

/** One main omp session's contribution, as written to the session state file. */
export interface PresenceThread {
	startedAt: number;
	lastPromptAt: number;
	working: boolean;
	activity: string;
	idleSince: number;
	model?: string;
	effort?: string;
	project?: string;
	tokens?: number;
}

export interface PresenceInput {
	threads: PresenceThread[];
	subagents: number;
}

export interface BuiltPresence {
	activity: DiscordActivity;
	details: string;
	state: string;
	working: boolean;
	model?: string;
	tokens?: number;
	subagents: number;
	threads: number;
}

export const OMP_URL = "https://github.com/can1357/oh-my-pi";
export const MAX_FIELD_LENGTH = 128;

/** Formats a token count the way Discord status lines usually read: 999, 1.2K, 3.4M tokens. */
export function formatTokens(count: number): string {
	if (!Number.isFinite(count) || count <= 0) return "";
	const round = (value: number) => value.toFixed(1).replace(/\.0$/, "");
	if (count >= 999_950) return `${round(count / 1_000_000)}M tokens`;
	if (count >= 1000) return `${round(count / 1_000)}K tokens`;
	const n = Math.round(count);
	return `${n} ${n === 1 ? "token" : "tokens"}`;
}

/** Truncates to at most `max` UTF-8 bytes without splitting a code point; adds an ellipsis. */
export function truncateUtf8(text: string, max: number = MAX_FIELD_LENGTH): string {
	if (!text) return "";
	if (Buffer.byteLength(text, "utf8") <= max) return text;
	const ellipsis = "…";
	const budget = max - Buffer.byteLength(ellipsis, "utf8");
	let used = 0;
	let out = "";
	for (const ch of text) {
		const bytes = Buffer.byteLength(ch, "utf8");
		if (used + bytes > budget) break;
		out += ch;
		used += bytes;
	}
	return out + ellipsis;
}

/** Display name for an omp model object, without provider prefixes or "(latest)" noise. */
export function modelLabel(model: unknown): string | undefined {
	if (typeof model === "string") {
		const trimmed = model.trim();
		return trimmed || undefined;
	}
	if (!model || typeof model !== "object") return undefined;
	const record = model as Record<string, unknown>;
	const raw =
		typeof record.name === "string" && record.name.trim()
			? record.name
			: typeof record.id === "string"
				? record.id
				: "";
	const label = raw.trim().replace(/ \(latest\)$/i, "");
	return label || undefined;
}

const MODEL_ACRONYMS: Record<string, string> = {
	ai: "AI",
	glm: "GLM",
	gpt: "GPT",
	oss: "OSS",
	vl: "VL",
	deepseek: "DeepSeek",
};

/**
 * Shortens hyphenated model ids for Discord: "DeepSeek-v4-1-flash-1214" -> "DeepSeek v4.1 Flash".
 * Label-style names that already contain spaces and no hyphens are left untouched.
 */
export function shortenModelLabel(label: string): string {
	const raw = label.trim();
	if (!raw) return "";
	if (/\s/.test(raw) && !/[-_]/.test(raw)) return raw;
	// Drop trailing snapshot/build tags: -1214, -20251101, -2025-01-01.
	const stripped = raw.replace(/[-_](?:\d{8}|\d{4}[-_]\d{2}[-_]\d{2}|\d{3,4})$/i, "");
	const tokens = stripped.split(/[-_\s]+/).filter(Boolean);
	const isNumber = (token: string) => /^\d{1,3}$/.test(token);
	const out: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		const version = /^v(\d+)$/i.exec(token);
		if (version) {
			let text = `v${version[1]}`;
			if (i + 1 < tokens.length && isNumber(tokens[i + 1]!)) {
				text += `.${tokens[++i]}`;
			}
			out.push(text);
			continue;
		}
		if (isNumber(token) && i + 1 < tokens.length && isNumber(tokens[i + 1]!)) {
			out.push(`${token}.${tokens[++i]}`);
			continue;
		}
		if (/^[a-z][a-z0-9]*$/i.test(token) && token === token.toLowerCase()) {
			out.push(MODEL_ACRONYMS[token] ?? token.charAt(0).toUpperCase() + token.slice(1));
			continue;
		}
		out.push(token);
	}
	return out.join(" ");
}

export function projectNameFromCwd(cwd: unknown): string | undefined {
	if (typeof cwd !== "string") return undefined;
	const trimmed = cwd.trim().replace(/[\\/]+$/g, "");
	if (!trimmed) return undefined;
	const parts = trimmed.split(/[\\/]/);
	const base = parts[parts.length - 1];
	return base && base.length > 0 ? base : undefined;
}

function newestFirst(a: PresenceThread, b: PresenceThread): number {
	return (
		Math.max(b.lastPromptAt || 0, b.idleSince || 0, b.startedAt || 0) -
		Math.max(a.lastPromptAt || 0, a.idleSince || 0, a.startedAt || 0)
	);
}

/**
 * Picks the session to show and builds the Discord activity. Working sessions win over idle ones;
 * ties go to the session prompted most recently.
 */
export function buildPresence(
	input: PresenceInput,
	settings: PresenceSettings,
	now: number = Date.now(),
): BuiltPresence | null {
	const threads = Array.isArray(input.threads) ? input.threads.filter(t => t && typeof t === "object") : [];
	if (threads.length === 0) return null;
	const working = threads.filter(t => t.working === true);
	const orderedWorking = [...working].sort(
		(a, b) => (b.lastPromptAt || 0) - (a.lastPromptAt || 0) || (b.startedAt || 0) - (a.startedAt || 0),
	);
	const orderedAll = [...threads].sort(newestFirst);
	const display = orderedWorking[0] ?? orderedAll[0]!;
	const workingCount = working.length;

	// Multi-session presence keeps the newest activity as details; the count goes in the state line.
	const detailsRaw = display.activity || (display.working ? "Thinking" : "Idle");
	const details = truncateUtf8(detailsRaw, MAX_FIELD_LENGTH);
	const model =
		display.model && settings.shortModel !== false ? shortenModelLabel(display.model) : display.model;

	const parts: string[] = [];
	if (settings.showProject && display.project) parts.push(display.project);
	if (settings.showModel && model) {
		parts.push(model);
		if (settings.showEffort && display.effort && display.effort !== "off") parts.push(display.effort);
	}
	// Tokens cover every running omp session (main threads and their subagents), including cache reads.
	let totalTokens = 0;
	for (const thread of threads) {
		if (typeof thread.tokens === "number" && thread.tokens > 0) totalTokens += thread.tokens;
	}
	const tokens = totalTokens > 0 ? Math.round(totalTokens) : undefined;
	if (settings.showTokens && tokens) parts.push(formatTokens(tokens));
	if (threads.length > 1) parts.push(`${threads.length} sessions`);
	const subagents = Math.max(0, Math.floor(Number(input.subagents) || 0));
	if (subagents > 0) parts.push(`${subagents} subagent${subagents === 1 ? "" : "s"}`);
	const state = truncateUtf8(parts.join(" · "), MAX_FIELD_LENGTH);

	const start = Math.max(0, Math.floor(display.startedAt || display.idleSince || now));
	const activity: DiscordActivity = {
		name: settings.appName || "omp",
		type: 0,
		details,
		timestamps: { start },
		instance: false,
	};
	if (state) activity.state = state;
	if (settings.largeImage) {
		activity.assets = { large_image: settings.largeImage, large_text: settings.appName || "omp" };
	}
	if (settings.showButtons) {
		activity.buttons = [{ label: "Oh My Pi", url: OMP_URL }];
	}

	return {
		activity,
		details,
		state,
		working: workingCount > 0,
		model,
		tokens,
		subagents,
		threads: threads.length,
	};
}

/** Stable representation used to avoid re-sending identical activity payloads. */
export function activitySignature(activity: DiscordActivity): string {
	return JSON.stringify({
		name: activity.name ?? "",
		type: activity.type ?? 0,
		details: activity.details ?? "",
		state: activity.state ?? "",
		start: activity.timestamps?.start ?? 0,
		assets: activity.assets ?? null,
		buttons: activity.buttons ?? null,
	});
}

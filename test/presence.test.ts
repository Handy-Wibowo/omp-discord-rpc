// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
import { describe, expect, test } from "bun:test";
import {
	activitySignature,
	buildPresence,
	formatTokens,
	modelLabel,
	projectNameFromCwd,
	shortenModelLabel,
	truncateUtf8,
	type PresenceSettings,
	type PresenceThread,
} from "../src/presence";

const settings: PresenceSettings = {
	enabled: true,
	clientId: "123456789012345678",
	appName: "omp",
	showProject: false,
	showModel: true,
	showTokens: true,
	showEffort: true,
	showButtons: true,
	showFiles: false,
	shortModel: true,
	largeImage: "",
};

function thread(overrides: Partial<PresenceThread> = {}): PresenceThread {
	const now = 1_700_000_000_000;
	return {
		startedAt: now,
		lastPromptAt: 0,
		working: false,
		activity: "Idle",
		idleSince: now,
		model: "DeepSeek V4.1 Flash",
		effort: "max",
		project: "demo",
		tokens: 1234,
		...overrides,
	};
}

describe("formatTokens", () => {
	test("formats small, thousands and millions", () => {
		expect(formatTokens(0)).toBe("");
		expect(formatTokens(1)).toBe("1 token");
		expect(formatTokens(999)).toBe("999 tokens");
		expect(formatTokens(1000)).toBe("1K tokens");
		expect(formatTokens(1234)).toBe("1.2K tokens");
		expect(formatTokens(79_600)).toBe("79.6K tokens");
		expect(formatTokens(999_950)).toBe("1M tokens");
		expect(formatTokens(1_250_000)).toBe("1.3M tokens");
	});
});

describe("truncateUtf8", () => {
	test("keeps short text and cuts long text under the byte limit", () => {
		expect(truncateUtf8("Thinking", 128)).toBe("Thinking");
		const long = "a".repeat(200);
		const cut = truncateUtf8(long, 128);
		expect(Buffer.byteLength(cut, "utf8")).toBeLessThanOrEqual(128);
		expect(cut.endsWith("…")).toBe(true);
	});

	test("does not split multi-byte code points", () => {
		const emoji = "🎮".repeat(60);
		const cut = truncateUtf8(emoji, 128);
		expect(Buffer.byteLength(cut, "utf8")).toBeLessThanOrEqual(128);
		expect(cut.endsWith("…")).toBe(true);
		expect(cut.slice(0, -1)).toBe("🎮".repeat(Math.floor((Buffer.byteLength(cut, "utf8") - 3) / 4)));
	});
});

describe("model and project labels", () => {
	test("prefers a model's name and strips (latest)", () => {
		expect(modelLabel({ id: "deepseek-v4-1-flash-1214", name: "DeepSeek V4.1 Flash (latest)" })).toBe("DeepSeek V4.1 Flash");
		expect(modelLabel({ id: "claude-opus-5-6" })).toBe("claude-opus-5-6");
		expect(modelLabel("gpt-5")).toBe("gpt-5");
		expect(modelLabel(undefined)).toBeUndefined();
	});

	test("shortens hyphenated model ids for Discord", () => {
		expect(shortenModelLabel("DeepSeek-v4-1-flash-1214")).toBe("DeepSeek v4.1 Flash");
		expect(shortenModelLabel("claude-opus-5-6")).toBe("Claude Opus 5.6");
		expect(shortenModelLabel("gpt-5-2")).toBe("GPT 5.2");
		expect(shortenModelLabel("deepseek-r1")).toBe("DeepSeek R1");
		expect(shortenModelLabel("claude-3-5-sonnet-20241022")).toBe("Claude 3.5 Sonnet");
		expect(shortenModelLabel("DeepSeek V4.1 Flash")).toBe("DeepSeek V4.1 Flash");
		expect(shortenModelLabel("")).toBe("");
	});

	test("takes the last path segment from Windows and POSIX paths", () => {
		expect(projectNameFromCwd("C:\\projects\\demo")).toBe("demo");
		expect(projectNameFromCwd("/home/me/code/omp/")).toBe("omp");
		expect(projectNameFromCwd("/")).toBeUndefined();
		expect(projectNameFromCwd("")).toBeUndefined();
	});
});

describe("buildPresence", () => {
	test("returns null without threads", () => {
		expect(buildPresence({ threads: [], subagents: 0 }, settings)).toBeNull();
	});

	test("idle thread shows Idle and model, effort, tokens", () => {
		const built = buildPresence({ threads: [thread()], subagents: 0 }, settings)!;
		expect(built.details).toBe("Idle");
		expect(built.state).toBe("DeepSeek V4.1 Flash · max · 1.2K tokens");
		expect(built.activity.name).toBe("omp");
		expect(built.activity.type).toBe(0);
		expect(built.activity.timestamps?.start).toBe(1_700_000_000_000);
		expect(built.activity.buttons?.[0]).toEqual({ label: "Oh My Pi", url: "https://github.com/can1357/oh-my-pi" });
	});

	test("working thread shows its activity and prefers working over recently prompted idle", () => {
		const idle = thread({ lastPromptAt: 1_700_000_010_000, idleSince: 1_700_000_010_000 });
		const working = thread({ working: true, activity: "Running tests", lastPromptAt: 1_700_000_001_000 });
		const built = buildPresence({ threads: [idle, working], subagents: 0 }, settings)!;
		expect(built.details).toBe("Running tests");
		expect(built.working).toBe(true);
	});

	test("two working threads use the newest activity and put the session count in the state line", () => {
		const a = thread({ working: true, activity: "Thinking", lastPromptAt: 1_700_000_002_000, model: "Model B" });
		const b = thread({ working: true, activity: "Editing files", lastPromptAt: 1_700_000_001_000, model: "Model A" });
		const built = buildPresence({ threads: [a, b], subagents: 0 }, settings)!;
		expect(built.details).toBe("Thinking");
		expect(built.state).toBe("Model B · max · 2.5K tokens · 2 sessions");
	});

	test("shortens hyphenated model ids in the state line, unless shortModel is off", () => {
		const raw = thread({ model: "DeepSeek-v4-1-flash-1214" });
		const short = buildPresence({ threads: [raw], subagents: 0 }, settings)!;
		expect(short.state).toBe("DeepSeek v4.1 Flash · max · 1.2K tokens");
		expect(short.model).toBe("DeepSeek v4.1 Flash");
		const long = buildPresence({ threads: [raw], subagents: 0 }, { ...settings, shortModel: false })!;
		expect(long.state).toBe("DeepSeek-v4-1-flash-1214 · max · 1.2K tokens");
		expect(long.model).toBe("DeepSeek-v4-1-flash-1214");
	});

	test("privacy flags remove project, model and tokens", () => {
		const privateSettings = { ...settings, showProject: false, showModel: false, showTokens: false, showButtons: false, largeImage: "" };
		const built = buildPresence({ threads: [thread()], subagents: 0 }, privateSettings)!;
		expect(built.state).toBe("");
		expect(built.activity.state).toBeUndefined();
		expect(built.activity.buttons).toBeUndefined();
		expect(built.activity.assets).toBeUndefined();
	});

	test("tokens are summed across every session, not just the displayed one", () => {
		const working = thread({ working: true, activity: "Thinking", tokens: 10_000, lastPromptAt: 1_700_000_002_000 });
		const otherWorking = thread({ working: true, activity: "Editing files", tokens: 5_000, lastPromptAt: 1_700_000_001_000 });
		const idle = thread({ working: false, activity: "Idle", tokens: 2_500, lastPromptAt: 1_700_000_000_000 });
		const built = buildPresence({ threads: [working, otherWorking, idle], subagents: 0 }, settings)!;
		expect(built.tokens).toBe(17_500);
		expect(built.details).toBe("Thinking");
		expect(built.state).toBe("DeepSeek V4.1 Flash · max · 17.5K tokens · 3 sessions");
	});

	test("showProject adds the folder name", () => {
		const built = buildPresence({ threads: [thread()], subagents: 0 }, { ...settings, showProject: true })!;
		expect(built.state).toBe("demo · DeepSeek V4.1 Flash · max · 1.2K tokens");
	});

	test("subagent count is appended to the state line", () => {
		const built = buildPresence({ threads: [thread({ working: true, activity: "Thinking" })], subagents: 2 }, settings)!;
		expect(built.state).toBe("DeepSeek V4.1 Flash · max · 1.2K tokens · 2 subagents");
		expect(built.activity.assets).toBeUndefined();
	});

	test("large image adds assets and long fields stay within 128 bytes", () => {
		const built = buildPresence(
			{ threads: [thread({ activity: `Editing ${"x".repeat(300)}`, model: "M".repeat(200) })], subagents: 0 },
			{ ...settings, largeImage: "https://raw.githubusercontent.com/Handy-Wibowo/omp-discord-rpc/main/assets/icon.png" },
		)!;
		expect(Buffer.byteLength(built.details, "utf8")).toBeLessThanOrEqual(128);
		expect(Buffer.byteLength(built.state, "utf8")).toBeLessThanOrEqual(128);
		expect(built.activity.assets?.large_image).toBe("https://raw.githubusercontent.com/Handy-Wibowo/omp-discord-rpc/main/assets/icon.png");
	});

	test("signature changes with text but not with object identity", () => {
		const one = buildPresence({ threads: [thread()], subagents: 0 }, settings)!;
		const two = buildPresence({ threads: [thread()], subagents: 0 }, settings)!;
		const three = buildPresence({ threads: [thread({ tokens: 2000 })], subagents: 0 }, settings)!;
		expect(activitySignature(one.activity)).toBe(activitySignature(two.activity));
		expect(activitySignature(one.activity)).not.toBe(activitySignature(three.activity));
	});
});

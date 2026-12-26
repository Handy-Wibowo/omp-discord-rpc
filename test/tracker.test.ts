// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OmpCommand, OmpContext, OmpEventHandler, OmpExtensionApi } from "../src/omp-types";
import { writeSharedConfig } from "../src/settings";
import { readJsonFile, sessionFile, stateFile, writeJsonAtomic, type PublishedState, type SessionFile } from "../src/state";
import { Tracker, type TrackerOptions } from "../src/tracker";

class FakePi implements OmpExtensionApi {
	readonly handlers = new Map<string, OmpEventHandler[]>();
	readonly commands = new Map<string, OmpCommand>();
	thinkingLevel?: string;

	on(event: string, handler: OmpEventHandler): void {
		const list = this.handlers.get(event) ?? [];
		list.push(handler);
		this.handlers.set(event, list);
	}

	registerCommand(name: string, command: OmpCommand): void {
		this.commands.set(name, command);
	}

	getThinkingLevel(): unknown {
		return this.thinkingLevel;
	}

	emit(event: string, payload: Record<string, unknown>, ctx: OmpContext): void {
		for (const handler of this.handlers.get(event) ?? []) {
			handler({ type: event, ...payload }, ctx);
		}
	}
}

const tempDirs: string[] = [];
const trackers: Tracker[] = [];

function setup(extraEnv: Record<string, string | undefined> = {}, options: Partial<TrackerOptions> = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-discord-rpc-tracker-"));
	tempDirs.push(dir);
	const env: NodeJS.ProcessEnv = {
		OMP_DISCORD_RPC_DIR: dir,
		PI_CONFIG_DIR: ".omp-test-missing",
		HOME: dir,
		USERPROFILE: dir,
		OMP_DISCORD_RPC_CLIENT_ID: "123456789012345678",
		...extraEnv,
	};
	const tracker = new Tracker({ env, pid: 4242, beatMs: 60_000, publishDelayMs: 1, startDaemon: false, ...options });
	trackers.push(tracker);
	return { dir, env, tracker };
}

function context(overrides: Partial<OmpContext> = {}): OmpContext {
	return {
		cwd: "E:\\ai_project",
		model: { id: "deepseek-v4-1-flash-1214", name: "DeepSeek V4.1 Flash" },
		hasUI: false,
		agent: { kind: "main", id: "main-1", name: "main" },
		sessionManager: { getSessionId: () => "session-1" },
		isIdle: () => false,
		...overrides,
	};
}

afterEach(() => {
	for (const tracker of trackers.splice(0)) tracker.dispose();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Tracker", () => {
	test("follows a main session through tools, tokens and idle", async () => {
		const { env, tracker } = setup();
		const pi = new FakePi();
		pi.thinkingLevel = "high";
		tracker.attach(pi);
		const ctx = context();

		pi.emit("session_start", {}, ctx);
		await tracker.flush();
		let file = readJsonFile<SessionFile>(sessionFile(4242, env));
		expect(file?.threads).toHaveLength(1);
		expect(file?.threads[0]).toMatchObject({
			working: false,
			activity: "Idle",
			model: "DeepSeek V4.1 Flash",
			effort: "high",
			project: "ai_project",
		});
		expect(file?.threads[0]?.tokens).toBeUndefined();
		expect(file?.settings.clientId).toBe("123456789012345678");

		pi.emit("input", { text: "fix the bug" }, ctx);
		pi.emit("before_agent_start", { reason: "prompt", prompt: "fix the bug" }, ctx);
		pi.emit("agent_start", {}, ctx);
		pi.emit("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: "bun test" } }, ctx);
		await tracker.flush();
		file = readJsonFile<SessionFile>(sessionFile(4242, env));
		expect(file?.threads[0]).toMatchObject({ working: true, activity: "Running tests" });
		expect(file?.threads[0]?.lastPromptAt).toBeGreaterThan(0);

		pi.emit("tool_execution_end", { toolCallId: "t1", toolName: "bash", isError: false }, ctx);
		await tracker.flush();
		file = readJsonFile<SessionFile>(sessionFile(4242, env));
		expect(file?.threads[0]).toMatchObject({ working: true, activity: "Thinking" });

		pi.emit("message_end", { message: { role: "assistant", usage: { input: 100, output: 50, cacheRead: 900, cacheWrite: 10 } } }, ctx);
		await tracker.flush();
		file = readJsonFile<SessionFile>(sessionFile(4242, env));
		expect(file?.threads[0]?.tokens).toBe(1060);

		pi.emit("agent_end", { willContinue: false, awaitingAsyncWork: false, messages: [] }, ctx);
		await tracker.flush();
		file = readJsonFile<SessionFile>(sessionFile(4242, env));
		expect(file?.threads[0]).toMatchObject({ working: false, activity: "Idle" });

		pi.emit("session_shutdown", {}, ctx);
		expect(fs.existsSync(sessionFile(4242, env))).toBe(false);
	});

	test("keeps working on a non-terminal settle and shows waiting for background work", async () => {
		const { env, tracker } = setup();
		const pi = new FakePi();
		tracker.attach(pi);
		const ctx = context();
		pi.emit("session_start", {}, ctx);
		pi.emit("agent_start", {}, ctx);
		pi.emit("agent_end", { willContinue: true, awaitingAsyncWork: false, messages: [] }, ctx);
		await tracker.flush();
		let file = readJsonFile<SessionFile>(sessionFile(4242, env));
		expect(file?.threads[0]).toMatchObject({ working: true, activity: "Thinking" });

		pi.emit("agent_end", { willContinue: false, awaitingAsyncWork: true, messages: [] }, ctx);
		await tracker.flush();
		file = readJsonFile<SessionFile>(sessionFile(4242, env));
		expect(file?.threads[0]).toMatchObject({ working: false, activity: "Waiting for background work" });
	});

	test("shows an activity override for compaction", async () => {
		const { env, tracker } = setup();
		const pi = new FakePi();
		tracker.attach(pi);
		const ctx = context();
		pi.emit("session_start", {}, ctx);
		pi.emit("agent_start", {}, ctx);
		pi.emit("auto_compaction_start", { reason: "threshold", action: "context-full" }, ctx);
		await tracker.flush();
		let file = readJsonFile<SessionFile>(sessionFile(4242, env));
		expect(file?.threads[0]?.activity).toBe("Compacting context");

		pi.emit("auto_compaction_end", { aborted: false, willRetry: false }, ctx);
		await tracker.flush();
		file = readJsonFile<SessionFile>(sessionFile(4242, env));
		expect(file?.threads[0]?.activity).toBe("Thinking");
	});

	test("counts running subagents and adds their tokens to the owner thread", async () => {
		const { env, tracker } = setup();
		const mainPi = new FakePi();
		tracker.attach(mainPi);
		mainPi.emit("session_start", {}, context());
		await tracker.flush();

		const subPi = new FakePi();
		tracker.attach(subPi);
		const subCtx = context({ agent: { kind: "sub", id: "sub-1", name: "task" } });
		subPi.emit("session_start", {}, subCtx);
		subPi.emit("agent_start", {}, subCtx);
		await tracker.flush();
		let file = readJsonFile<SessionFile>(sessionFile(4242, env));
		expect(file?.subagents).toBe(1);

		subPi.emit("message_end", { message: { role: "assistant", usage: { output: 40 } } }, subCtx);
		await tracker.flush();
		file = readJsonFile<SessionFile>(sessionFile(4242, env));
		expect(file?.threads[0]?.tokens).toBe(40);
		expect(file?.subagents).toBe(1);

		subPi.emit("agent_end", { willContinue: false, messages: [] }, subCtx);
		await tracker.flush();
		file = readJsonFile<SessionFile>(sessionFile(4242, env));
		expect(file?.subagents).toBe(0);

		const advisorPi = new FakePi();
		tracker.attach(advisorPi);
		const advisorCtx = context({ agent: { kind: "sub", id: "advisor", name: "advisor" } });
		advisorPi.emit("session_start", {}, advisorCtx);
		advisorPi.emit("agent_start", {}, advisorCtx);
		await tracker.flush();
		file = readJsonFile<SessionFile>(sessionFile(4242, env));
		expect(file?.subagents).toBe(0);
	});

	test("counts tokens already in the session history, before the plugin loaded", async () => {
		const { env, tracker } = setup();
		const pi = new FakePi();
		tracker.attach(pi);
		const entries = [
			{ type: "session", id: "session-1" },
			{ type: "message", message: { role: "user", content: "hello" } },
			{ type: "message", message: { role: "assistant", usage: { input: 100, output: 50, cacheRead: 900, cacheWrite: 10 } } },
			{ type: "model_usage", usage: { input: 5000, output: 5000 } },
			{ type: "message", message: { role: "assistant", usage: { input: 200, output: 20, cacheRead: 0, cacheWrite: 20 } } },
		];
		const ctx = context({
			sessionManager: { getSessionId: () => "session-1", getEntries: () => entries },
		});
		pi.emit("session_start", {}, ctx);
		await tracker.flush();
		let file = readJsonFile<SessionFile>(sessionFile(4242, env));
		expect(file?.threads[0]?.tokens).toBe(1300);

		// New turns add on top of the seeded history instead of replacing it.
		pi.emit("message_end", { message: { role: "assistant", usage: { input: 10, output: 5, cacheRead: 100 } } }, ctx);
		await tracker.flush();
		file = readJsonFile<SessionFile>(sessionFile(4242, env));
		expect(file?.threads[0]?.tokens).toBe(1415);
	});

	test("seeds the token count from the new session history on switch", async () => {
		const { env, tracker } = setup();
		const pi = new FakePi();
		tracker.attach(pi);
		const ctx = context();
		pi.emit("session_start", {}, ctx);
		pi.emit("agent_start", {}, ctx);
		pi.emit("message_end", { message: { role: "assistant", usage: { output: 500 } } }, ctx);
		await tracker.flush();

		const switched = context({
			sessionManager: {
				getSessionId: () => "session-2",
				getEntries: () => [
					{ type: "message", message: { role: "assistant", usage: { input: 400, output: 100, cacheRead: 500 } } },
				],
			},
		});
		pi.emit("session_switch", { reason: "resume" }, switched);
		await tracker.flush();
		expect(readJsonFile<SessionFile>(sessionFile(4242, env))?.threads[0]?.tokens).toBe(1000);
	});

	test("resets a thread when the session switches", async () => {
		const { env, tracker } = setup();
		const pi = new FakePi();
		tracker.attach(pi);
		const ctx = context();
		pi.emit("session_start", {}, ctx);
		pi.emit("agent_start", {}, ctx);
		pi.emit("message_end", { message: { role: "assistant", usage: { output: 500 } } }, ctx);
		await tracker.flush();
		expect(readJsonFile<SessionFile>(sessionFile(4242, env))?.threads[0]?.tokens).toBe(500);

		const switched = context({ sessionManager: { getSessionId: () => "session-2" } });
		pi.emit("session_switch", { reason: "new", previousSessionFile: undefined }, switched);
		await tracker.flush();
		const thread = readJsonFile<SessionFile>(sessionFile(4242, env))?.threads[0];
		expect(thread?.tokens).toBeUndefined();
		expect(thread).toMatchObject({ working: false, activity: "Idle" });
	});

	test("/discord-rpc name sets, toggles and resets the display name", async () => {
		const { dir, env, tracker } = setup();
		const pi = new FakePi();
		tracker.attach(pi);
		const ctx = context();
		pi.emit("session_start", {}, ctx);
		await tracker.flush();
		const command = pi.commands.get("discord-rpc");
		expect(command).toBeDefined();
		if (!command) return;

		await command.handler("name Tern", ctx);
		expect(readJsonFile<{ app_name?: string }>(path.join(dir, "config.json"))?.app_name).toBe("Tern");
		expect(readJsonFile<SessionFile>(sessionFile(4242, env))?.settings.appName).toBe("Tern");

		// Bare `name` toggles between Tern and omp.
		await command.handler("name", ctx);
		expect(readJsonFile<{ app_name?: string }>(path.join(dir, "config.json"))?.app_name).toBe("omp");
		expect(readJsonFile<SessionFile>(sessionFile(4242, env))?.settings.appName).toBe("omp");

		await command.handler("name My Work omp", ctx);
		expect(readJsonFile<{ app_name?: string }>(path.join(dir, "config.json"))?.app_name).toBe("My Work omp");
		expect(readJsonFile<SessionFile>(sessionFile(4242, env))?.settings.appName).toBe("My Work omp");

		await command.handler("name reset", ctx);
		expect(readJsonFile<{ app_name?: string }>(path.join(dir, "config.json"))?.app_name).toBeUndefined();
		expect(readJsonFile<SessionFile>(sessionFile(4242, env))?.settings.appName).toBe("omp");
	});

	test("warns once without a client id and writes no session file", async () => {
		const { env, tracker } = setup({ OMP_DISCORD_RPC_CLIENT_ID: undefined });
		const pi = new FakePi();
		const notes: { message: string; type?: string }[] = [];
		const ctx = context({
			hasUI: true,
			ui: { notify: (message, type) => notes.push({ message, type }) },
		});
		tracker.attach(pi);
		pi.emit("session_start", {}, ctx);
		await tracker.flush();
		expect(fs.existsSync(sessionFile(4242, env))).toBe(false);
		expect(notes).toHaveLength(1);
		expect(notes[0]?.type).toBe("warning");
		expect(notes[0]?.message).toContain("Discord application ID");

		await tracker.flush();
		expect(notes).toHaveLength(1);
	});

	test("shared config client_id enables publishing; /discord-rpc toggles, sets id and reports status", async () => {
		const { dir, env, tracker } = setup({ OMP_DISCORD_RPC_CLIENT_ID: undefined });
		const pi = new FakePi();
		const notes: { message: string; type?: string }[] = [];
		const ctx = context({
			hasUI: true,
			ui: { notify: (message, type) => notes.push({ message, type }) },
		});
		tracker.attach(pi);
		pi.emit("session_start", {}, ctx);
		await tracker.flush();
		expect(fs.existsSync(sessionFile(4242, env))).toBe(false);

		writeSharedConfig({ client_id: "999999999999999999" }, env);
		await tracker.flush();
		expect(readJsonFile<SessionFile>(sessionFile(4242, env))?.settings.clientId).toBe("999999999999999999");

		const command = pi.commands.get("discord-rpc");
		expect(command).toBeDefined();
		if (!command) return;
		await command.handler("off", ctx);
		expect(fs.existsSync(sessionFile(4242, env))).toBe(false);
		expect(readJsonFile<{ enabled?: boolean }>(path.join(dir, "config.json"))?.enabled).toBe(false);

		await command.handler("on", ctx);
		expect(fs.existsSync(sessionFile(4242, env))).toBe(true);

		await command.handler("id 12345", ctx);
		expect(notes.at(-1)?.type).toBe("error");

		await command.handler("id 123456789012345678", ctx);
		expect(readJsonFile<{ client_id?: string }>(path.join(dir, "config.json"))?.client_id).toBe("123456789012345678");
		await tracker.flush();
		expect(readJsonFile<SessionFile>(sessionFile(4242, env))?.settings.clientId).toBe("123456789012345678");

		writeJsonAtomic(stateFile(env), {
			pid: 1,
			updatedAt: Date.now(),
			active: true,
			enabled: true,
			configured: true,
			connected: true,
			working: true,
			details: "Thinking",
			state: "DeepSeek V4.1 Flash · max",
			model: "DeepSeek V4.1 Flash",
			tokens: 0,
			subagents: 0,
			threads: 1,
			error: "",
		} satisfies PublishedState);
		await command.handler("status", ctx);
		expect(notes.at(-1)?.message).toContain("connected — Thinking · DeepSeek V4.1 Flash · max");
	});
});

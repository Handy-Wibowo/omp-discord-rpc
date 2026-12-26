// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DiscordDaemon } from "../src/daemon";
import type { PresenceSettings, PresenceThread } from "../src/presence";
import { readJsonFile, readPublishedState, sessionFile, sessionsDir, stateFile } from "../src/state";
import { FakeDiscord, temporarySocketPath } from "./fake-discord";

const tempDirs: string[] = [];
const daemons: DiscordDaemon[] = [];
const servers: FakeDiscord[] = [];

afterEach(async () => {
	for (const daemon of daemons.splice(0)) daemon.disconnect();
	for (const server of servers.splice(0)) await server.stop();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const BASE_SETTINGS: PresenceSettings = {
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

const T0 = 1_700_000_000_000;

function thread(overrides: Partial<PresenceThread> = {}): PresenceThread {
	return {
		startedAt: T0,
		lastPromptAt: T0 + 1,
		working: false,
		activity: "Idle",
		idleSince: T0 + 1,
		model: "DeepSeek V4.1 Flash",
		effort: "max",
		project: "ai_project",
		tokens: 1234,
		...overrides,
	};
}

function makeEnv(ipcPath?: string): { dir: string; env: NodeJS.ProcessEnv } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-discord-rpc-daemon-"));
	tempDirs.push(dir);
	const env: NodeJS.ProcessEnv = { OMP_DISCORD_RPC_DIR: dir };
	if (ipcPath) env.OMP_DISCORD_RPC_IPC_PATH = ipcPath;
	return { dir, env };
}

function writeSession(
	env: NodeJS.ProcessEnv,
	pid: number,
	threads: PresenceThread[],
	options: { settings?: PresenceSettings; subagents?: number; at?: number } = {},
): void {
	fs.mkdirSync(sessionsDir(env), { recursive: true });
	fs.writeFileSync(
		sessionFile(pid, env),
		JSON.stringify({
			pid,
			version: "0.1.0",
			at: options.at ?? T0,
			settings: options.settings ?? BASE_SETTINGS,
			threads,
			subagents: options.subagents ?? 0,
		}),
	);
}

function makeDaemon(env: NodeJS.ProcessEnv, options: { sendGapMs?: number; lingerMs?: number; now?: () => number; logs?: string[] } = {}) {
	const logs = options.logs ?? [];
	const daemon = new DiscordDaemon({
		env,
		tickMs: 1000,
		sendGapMs: options.sendGapMs ?? 0,
		lingerMs: options.lingerMs ?? 5000,
		sessionStaleMs: 15_000,
		now: options.now ?? (() => T0),
		isAlive: () => true,
		log: message => logs.push(message),
	});
	daemons.push(daemon);
	return daemon;
}

describe("DiscordDaemon", () => {
	test("publishes a working session and writes the widget state file", async () => {
		const server = await FakeDiscord.start();
		servers.push(server);
		const { env } = makeEnv(server.path);
		const settings = { ...BASE_SETTINGS, showProject: true };
		writeSession(
			env,
			101,
			[thread({ working: true, activity: "Thinking", startedAt: T0 - 5000, lastPromptAt: T0 - 1000, tokens: 1234 })],
			{ settings, subagents: 1 },
		);
		const daemon = makeDaemon(env);

		expect(await daemon.tick(T0)).toBe(true);
		await server.waitFor(() => server.activities.length === 1);
		const activity = server.activities[0];
		expect(activity).toMatchObject({
			name: "omp",
			type: 0,
			details: "Thinking",
			state: "ai_project · DeepSeek V4.1 Flash · max · 1.2K tokens · 1 subagent",
			timestamps: { start: T0 - 5000 },
		});
		expect(activity?.buttons).toEqual([{ label: "Oh My Pi", url: "https://github.com/can1357/oh-my-pi" }]);
		expect(server.handshakes[0]).toEqual({ v: 1, client_id: BASE_SETTINGS.clientId });

		const state = readPublishedState(env);
		expect(state).toMatchObject({
			active: true,
			enabled: true,
			configured: true,
			connected: true,
			working: true,
			details: "Thinking",
			model: "DeepSeek V4.1 Flash",
			tokens: 1234,
			subagents: 1,
			threads: 1,
		});
		expect(state?.updatedAt).toBe(T0);
	});

	test("throttles presence updates to the send gap", async () => {
		const server = await FakeDiscord.start();
		servers.push(server);
		const { env } = makeEnv(server.path);
		let clock = T0;
		const daemon = makeDaemon(env, { sendGapMs: 5000, now: () => clock });

		writeSession(env, 102, [thread({ working: true, activity: "Thinking", at: T0 })]);
		clock = T0;
		await daemon.tick(clock);
		await server.waitFor(() => server.activities.length === 1);

		writeSession(env, 102, [thread({ working: true, activity: "Running tests", at: clock + 1000 })]);
		clock = T0 + 1000;
		await daemon.tick(clock);
		writeSession(env, 102, [thread({ working: true, activity: "Editing files", at: clock + 1000 })]);
		clock = T0 + 2000;
		await daemon.tick(clock);
		expect(server.activities.length).toBe(1);

		writeSession(env, 102, [thread({ working: true, activity: "Editing files", at: clock + 4000 })]);
		clock = T0 + 6000;
		await daemon.tick(clock);
		await server.waitFor(() => server.activities.length === 2, "second activity");
		expect(server.activities[1]?.details).toBe("Editing files");
	});

	test("re-sends an unchanged activity as a heartbeat so an idle session stays on Discord", async () => {
		const server = await FakeDiscord.start();
		servers.push(server);
		const { env } = makeEnv(server.path);
		let clock = T0;
		const daemon = makeDaemon(env, { sendGapMs: 5000, heartbeatMs: 15_000, now: () => clock });
		writeSession(env, 150, [thread({ working: false, activity: "Idle", tokens: 500, at: T0 })]);

		await daemon.tick(T0);
		await server.waitFor(() => server.activities.length === 1);
		expect(server.activities[0]?.details).toBe("Idle");

		// Same payload, past the send gap but before the heartbeat: no redundant update.
		clock = T0 + 6000;
		writeSession(env, 150, [thread({ working: false, activity: "Idle", tokens: 500 })], { at: clock });
		await daemon.tick(clock);
		expect(server.activities.length).toBe(1);

		// Same payload after the heartbeat interval: re-sent so Discord keeps showing it.
		clock = T0 + 16_000;
		writeSession(env, 150, [thread({ working: false, activity: "Idle", tokens: 500 })], { at: clock });
		await daemon.tick(clock);
		await server.waitFor(() => server.activities.length === 2);
		expect(server.activities[1]).toEqual(server.activities[0]);
	});

	test("aggregates sessions across processes, preferring working and most recently prompted", async () => {
		const server = await FakeDiscord.start();
		servers.push(server);
		const { env } = makeEnv(server.path);
		const settings = { ...BASE_SETTINGS, showProject: false };
		writeSession(
			env,
			201,
			[thread({ working: true, activity: "Thinking", model: "Model A", lastPromptAt: T0 - 200, startedAt: T0 - 5000 })],
			{ settings },
		);
		writeSession(
			env,
			202,
			[thread({ working: true, activity: "Editing files", model: "Model B", lastPromptAt: T0 - 100, startedAt: T0 - 4000 })],
			{ settings, subagents: 2 },
		);
		writeSession(
			env,
			203,
			[thread({ working: false, activity: "Idle", model: "Model C", lastPromptAt: T0 - 50, startedAt: T0 - 3000 })],
			{ settings },
		);
		const daemon = makeDaemon(env);
		await daemon.tick(T0);
		await server.waitFor(() => server.activities.length === 1);
		expect(server.activities[0]?.details).toBe("Editing files");
		expect(server.activities[0]?.state).toBe("Model B · max · 3.7K tokens · 3 sessions · 2 subagents");
		const state = readPublishedState(env);
		expect(state?.threads).toBe(3);
		expect(state?.subagents).toBe(2);
		expect(state?.tokens).toBe(3702);
	});

	test("a single working session beats a recently prompted idle session", async () => {
		const server = await FakeDiscord.start();
		servers.push(server);
		const { env } = makeEnv(server.path);
		writeSession(env, 211, [thread({ working: true, activity: "Running tests", lastPromptAt: T0 - 900 })]);
		writeSession(env, 212, [thread({ working: false, activity: "Idle", lastPromptAt: T0 - 10, idleSince: T0 - 10 })]);
		const daemon = makeDaemon(env);
		await daemon.tick(T0);
		await server.waitFor(() => server.activities.length === 1);
		expect(server.activities[0]?.details).toBe("Running tests");
	});

	test("does not connect when disabled or without an application ID", async () => {
		const server = await FakeDiscord.start();
		servers.push(server);
		const { env } = makeEnv(server.path);
		writeSession(env, 301, [thread({ working: true, activity: "Thinking" })], {
			settings: { ...BASE_SETTINGS, enabled: false },
		});
		const daemon = makeDaemon(env);
		await daemon.tick(T0);
		expect(server.connectionCount).toBe(0);
		expect(readPublishedState(env)).toMatchObject({ active: true, enabled: false, configured: true, connected: false });

		writeSession(env, 301, [thread({ working: true, activity: "Thinking" })], {
			settings: { ...BASE_SETTINGS, clientId: "" },
		});
		await daemon.tick(T0 + 2000);
		expect(server.connectionCount).toBe(0);
		const state = readPublishedState(env);
		expect(state).toMatchObject({ active: true, enabled: true, configured: false, connected: false });
	});

	test("prunes stale sessions, clears presence and stops after the linger window", async () => {
		const server = await FakeDiscord.start();
		servers.push(server);
		const { env } = makeEnv(server.path);
		writeSession(env, 401, [thread({ working: true, activity: "Thinking", at: T0 })]);
		const daemon = makeDaemon(env, { lingerMs: 5000 });

		await daemon.tick(T0);
		await server.waitFor(() => server.activities.length === 1);

		// 20 s later the session file is stale (> 15 s), so it is pruned and the presence is cleared.
		expect(await daemon.tick(T0 + 20_000)).toBe(true);
		expect(fs.existsSync(sessionFile(401, env))).toBe(false);
		expect(readPublishedState(env)).toMatchObject({ active: false, connected: false });
		await server.waitFor(() => server.activities.length === 2);
		expect(server.activities[1]).toBeNull();

		expect(await daemon.tick(T0 + 25_001)).toBe(false);
	});

	test("records connection failures and recovers when Discord starts", async () => {
		const socketPath = temporarySocketPath("daemon");
		const { env } = makeEnv(socketPath);
		const logs: string[] = [];
		let clock = T0;
		const daemon = makeDaemon(env, { now: () => clock, logs });
		writeSession(env, 501, [thread({ working: true, activity: "Thinking", at: T0 })]);

		await daemon.tick(clock);
		expect(daemon.connected).toBe(false);
		const failed = readPublishedState(env);
		expect(failed).toMatchObject({ active: true, enabled: true, configured: true, connected: false });
		expect(failed?.error.length).toBeGreaterThan(0);

		const server = await FakeDiscord.start({ path: socketPath });
		servers.push(server);
		clock = T0 + 2000;
		writeSession(env, 501, [thread({ working: true, activity: "Thinking", at: clock })]);
		await daemon.tick(clock);
		await server.waitFor(() => server.activities.length === 1);
		const recovered = readPublishedState(env);
		expect(recovered).toMatchObject({ connected: true, error: "" });
	});

	test("reconnects and re-publishes after Discord drops the connection", async () => {
		const server = await FakeDiscord.start();
		servers.push(server);
		const { env } = makeEnv(server.path);
		const daemon = makeDaemon(env);
		writeSession(env, 601, [thread({ working: true, activity: "Thinking", at: T0 })]);
		await daemon.tick(T0);
		await server.waitFor(() => server.activities.length === 1);

		const dropped = Promise.withResolvers<void>();
		daemon.onConnectionChange = () => {
			if (!daemon.connected) dropped.resolve();
		};
		server.sendClose(4000, "User logged out");
		await dropped.promise;
		daemon.onConnectionChange = undefined;
		writeSession(env, 601, [thread({ working: true, activity: "Thinking", at: T0 + 2000 })]);
		await daemon.tick(T0 + 2000);
		await server.waitFor(() => server.activities.length === 2);
		expect(server.connectionCount).toBe(2);
	});

	test("reports a refused application ID without throwing", async () => {
		const server = await FakeDiscord.start({ reject: { code: 4000, message: "Invalid Client ID" } });
		servers.push(server);
		const { env } = makeEnv(server.path);
		const logs: string[] = [];
		const daemon = makeDaemon(env, { logs });
		writeSession(env, 701, [thread({ working: true, activity: "Thinking", at: T0 })]);

		await daemon.tick(T0);
		const state = readPublishedState(env);
		expect(state).toMatchObject({ active: true, connected: false });
		expect(state?.error).toContain("Invalid Client ID");
		expect(logs.some(line => line.includes("Invalid Client ID"))).toBe(true);
	});

	test("restores an empty inactive state when it exits", async () => {
		const { env } = makeEnv();
		const daemon = makeDaemon(env);
		await daemon.tick(T0);
		expect(readJsonFile(stateFile(env))).toBeDefined();
		expect(readPublishedState(env)).toMatchObject({ active: false, connected: false });
	});
});

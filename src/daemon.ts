// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
// Background publisher for Discord Rich Presence. One daemon per user holds the single IPC
// connection to the Discord desktop app, reads every omp process's session file, and publishes
// the most relevant activity; it exits a few seconds after the last omp session goes away.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DiscordIpc, type DiscordConnection } from "./discord";
import { activitySignature, buildPresence, type PresenceThread } from "./presence";
import { isValidClientId } from "./settings";
import {
	appendLog,
	isProcessAlive,
	lockFile,
	readJsonFile,
	readSessions,
	removeFile,
	stateFile,
	writeJsonAtomic,
	LOCK_STALE_MS,
	type LockInfo,
	type PublishedState,
	type SessionFile,
} from "./state";
import { VERSION } from "./version";

export interface DaemonOptions {
	env?: NodeJS.ProcessEnv;
	tickMs?: number;
	lingerMs?: number;
	sendGapMs?: number;
	/** Re-send an unchanged activity this often so Discord keeps showing it while omp is idle. */
	heartbeatMs?: number;
	sessionStaleMs?: number;
	version?: string;
	connect?: (clientId: string) => Promise<DiscordConnection>;
	isAlive?: (pid: number) => boolean;
	now?: () => number;
	log?: (message: string) => void;
}

interface StatePatch extends Partial<Omit<PublishedState, "pid" | "updatedAt">> {}

export class DiscordDaemon {
	private client: DiscordConnection | undefined;
	private clientId: string | undefined;
	private lastSignature = "";
	private lastSentAt = 0;
	private emptySince: number | undefined;
	private lastError = "";
	private readonly env: NodeJS.ProcessEnv;
	private readonly tickMs: number;
	private readonly lingerMs: number;
	private readonly sendGapMs: number;
	private readonly heartbeatMs: number;
	private readonly sessionStaleMs: number;
	private readonly connectImpl: (clientId: string) => Promise<DiscordConnection>;
	private readonly isAlive: (pid: number) => boolean;
	private readonly now: () => number;
	private readonly log: (message: string) => void;
	/** Called whenever the Discord connection opens or closes (tests wait on this instead of sleeping). */
	onConnectionChange?: () => void;

	constructor(options: DaemonOptions = {}) {
		this.env = options.env ?? process.env;
		this.tickMs = options.tickMs ?? 2000;
		this.lingerMs = options.lingerMs ?? Math.max(6000, this.tickMs * 3);
		// Discord allows 5 presence updates per 20 s; at the default 2 s tick this sends at most every 6 s.
		this.sendGapMs = options.sendGapMs ?? Math.max(4500, this.tickMs * 2 + 400);
		// A static presence can be dropped by Discord (or silently lost on a reconnect); re-send it while idle.
		const envHeartbeat = Number(this.env.OMP_DISCORD_RPC_HEARTBEAT_MS);
		this.heartbeatMs =
			options.heartbeatMs ?? (Number.isFinite(envHeartbeat) && envHeartbeat >= 5000 ? envHeartbeat : 15_000);
		this.sessionStaleMs = options.sessionStaleMs ?? 15_000;
		this.connectImpl = options.connect ?? (clientId => DiscordIpc.connect(clientId, { env: this.env }));
		this.isAlive = options.isAlive ?? isProcessAlive;
		this.now = options.now ?? Date.now;
		this.log = options.log ?? (message => appendLog(message, this.env));
	}

	/** One pass: read session files, update Discord and state.json. Returns false once idle past linger. */
	async tick(now: number = this.now()): Promise<boolean> {
		const sessions = readSessions({ now, staleMs: this.sessionStaleMs, isAlive: this.isAlive, env: this.env });
		const candidates = this.collectThreads(sessions);
		if (candidates.length === 0) {
			if (sessions.length === 0) {
				this.emptySince ??= now;
				if (this.client) this.disconnect();
				this.publishState(now, { active: false, enabled: false, configured: false, connected: false });
				return now - this.emptySince < this.lingerMs;
			}
			// Session files with no main threads (subagent-only process): nothing to show yet.
			if (this.client) this.disconnect();
			this.publishState(now, { active: false, enabled: false, configured: false, connected: false });
			return true;
		}
		this.emptySince = undefined;

		const display = candidates[0]!;
		const settings = display.file.settings;
		const configured = isValidClientId(settings.clientId);
		const subagents = sessions.reduce((sum, file) => sum + Math.max(0, Math.floor(Number(file.subagents) || 0)), 0);
		const presence = buildPresence({ threads: candidates.map(c => c.thread), subagents }, settings, now);
		if (!presence) return true;

		const summary: StatePatch = {
			active: true,
			enabled: settings.enabled,
			configured,
			details: presence.details,
			state: presence.state,
			working: presence.working,
			model: presence.model ?? "",
			tokens: presence.tokens ?? 0,
			subagents: presence.subagents,
			threads: presence.threads,
		};

		if (!settings.enabled || !configured) {
			if (this.client) this.disconnect();
			this.publishState(now, { ...summary, connected: false });
			return true;
		}

		if (!this.client || !this.client.isOpen || this.clientId !== settings.clientId) {
			if (this.client) this.disconnect();
			try {
				const client = await this.connectImpl(settings.clientId);
				this.client = client;
				this.clientId = settings.clientId;
				this.lastSignature = "";
				this.lastSentAt = 0;
				this.lastError = "";
				this.onConnectionChange?.();
				client.callbacks = {
					onClose: error => {
						if (this.client !== client) return;
						this.lastError = error?.message ?? "Discord closed the connection";
						this.client = undefined;
						this.clientId = undefined;
						this.lastSignature = "";
						this.onConnectionChange?.();
					},
					onError: error => {
						this.lastError = error.message;
						this.log(`discord error: ${error.message}`);
					},
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (message !== this.lastError) this.log(`connect failed: ${message}`);
				this.lastError = message;
				this.publishState(now, { ...summary, connected: false, error: message });
				return true;
			}
		}

		const client = this.client;
		if (!client) return true;
		const signature = activitySignature(presence.activity);
		const changed = signature !== this.lastSignature;
		const due = now - this.lastSentAt >= this.sendGapMs;
		const heartbeatDue = now - this.lastSentAt >= this.heartbeatMs;
		// Send on a real change, or re-send the same activity as a keepalive so an idle omp stays on Discord.
		if (due && (changed || heartbeatDue)) {
			if (client.setActivity(presence.activity)) {
				this.lastSignature = signature;
				this.lastSentAt = now;
			}
		}
		this.publishState(now, { ...summary, connected: client.isOpen, error: this.lastError });
		return true;
	}

	/** Whether a live Discord IPC connection is held right now. */
	get connected(): boolean {
		return this.client?.isOpen === true;
	}

	/** Clears the activity and closes the Discord connection. */
	disconnect(): void {
		const client = this.client;
		this.client = undefined;
		this.clientId = undefined;
		this.lastSignature = "";
		this.lastSentAt = 0;
		if (!client) return;
		try {
			if (client.isOpen) client.clearActivity();
		} catch {}
		try {
			client.close();
		} catch {}
		this.onConnectionChange?.();
	}

	private collectThreads(sessions: SessionFile[]): { thread: PresenceThread; file: SessionFile }[] {
		const candidates: { thread: PresenceThread; file: SessionFile }[] = [];
		for (const file of sessions) {
			for (const thread of file.threads) {
				if (thread && typeof thread === "object") candidates.push({ thread, file });
			}
		}
		candidates.sort(
			(a, b) =>
				Number(b.thread.working) - Number(a.thread.working) ||
				(b.thread.lastPromptAt || 0) - (a.thread.lastPromptAt || 0) ||
				(b.thread.startedAt || 0) - (a.thread.startedAt || 0),
		);
		return candidates;
	}

	private publishState(now: number, patch: StatePatch): void {
		const state: PublishedState = {
			pid: process.pid,
			updatedAt: now,
			active: false,
			enabled: false,
			configured: false,
			connected: false,
			working: false,
			details: "",
			state: "",
			model: "",
			tokens: 0,
			subagents: 0,
			threads: 0,
			error: "",
			...patch,
		};
		try {
			writeJsonAtomic(stateFile(this.env), state);
		} catch {}
	}
}

export interface DaemonRuntimeOptions extends DaemonOptions {
	useLock?: boolean;
}

function delay(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

export async function runDaemon(options: DaemonRuntimeOptions = {}): Promise<void> {
	const env = options.env ?? process.env;
	const now = options.now ?? Date.now;
	const tickMs = options.tickMs ?? 2000;
	const version = options.version ?? VERSION;
	const alive = options.isAlive ?? isProcessAlive;
	const lock = lockFile(env);
	const useLock = options.useLock !== false;

	const ownedLock = (): boolean => {
		const current = readJsonFile<LockInfo>(lock);
		return !current || current.pid === process.pid;
	};

	if (useLock) {
		const existing = readJsonFile<LockInfo>(lock);
		if (existing && existing.pid !== process.pid && alive(existing.pid) && now() - existing.at < LOCK_STALE_MS) {
			return;
		}
		try {
			writeJsonAtomic(lock, { pid: process.pid, version, at: now() } satisfies LockInfo);
		} catch {}
		await delay(Math.max(10, Math.floor(tickMs / 10)));
		const current = readJsonFile<LockInfo>(lock);
		if (current && current.pid !== process.pid) return;
	}

	const daemon = new DiscordDaemon({ ...options, env, now, isAlive: alive, tickMs, version });
	const heartbeat = (): boolean => {
		if (!useLock) return true;
		if (!ownedLock()) return false;
		try {
			writeJsonAtomic(lock, { pid: process.pid, version, at: now() } satisfies LockInfo);
		} catch {}
		return true;
	};

	try {
		heartbeat();
		while (await daemon.tick()) {
			if (!heartbeat()) break;
			await delay(tickMs);
		}
	} finally {
		daemon.disconnect();
		if (!useLock || ownedLock()) {
			try {
				writeJsonAtomic(stateFile(env), {
					pid: process.pid,
					updatedAt: now(),
					active: false,
					enabled: false,
					configured: false,
					connected: false,
					working: false,
					details: "",
					state: "",
					model: "",
					tokens: 0,
					subagents: 0,
					threads: 0,
					error: "",
				} satisfies PublishedState);
			} catch {}
			if (useLock) removeFile(lock);
		}
	}
}

function isDirectRun(): boolean {
	const meta = import.meta as ImportMeta & { main?: boolean };
	if (typeof meta.main === "boolean") return meta.main;
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return path.resolve(entry) === fileURLToPath(new URL(import.meta.url));
	} catch {
		return false;
	}
}

if (isDirectRun()) {
	runDaemon().then(
		() => process.exit(0),
		error => {
			appendLog(`daemon failed: ${error instanceof Error ? error.message : String(error)}`);
			process.exit(1);
		},
	);
}

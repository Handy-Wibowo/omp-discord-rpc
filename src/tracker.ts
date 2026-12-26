// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
// Per-omp-process tracker: follows every main session and subagent in this process through omp's
// extension events and writes one session file for the Discord daemon to aggregate.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread } from "node:worker_threads";
import { describeToolActivity } from "./activity";
import { asNumber, asRecord, asString, type OmpContext, type OmpExtensionApi } from "./omp-types";
import { modelLabel, projectNameFromCwd } from "./presence";
import { isValidClientId, loadSettings, writeSharedConfig, type Settings } from "./settings";
import {
	appendLog,
	isProcessAlive,
	lockFile,
	readJsonFile,
	readPublishedState,
	removeFile,
	sessionFile,
	writeJsonAtomic,
	LOCK_STALE_MS,
	type LockInfo,
	type SessionFile,
	type SessionThread,
} from "./state";
import { VERSION } from "./version";

/** Total tokens for one assistant usage record, cache reads included. */
function usageTotal(raw: unknown): number {
	const usage = asRecord(raw);
	if (!usage) return 0;
	const total =
		(asNumber(usage.input) ?? 0) +
		(asNumber(usage.output) ?? 0) +
		(asNumber(usage.cacheWrite) ?? 0) +
		(asNumber(usage.cacheRead) ?? 0);
	return total > 0 ? total : 0;
}

interface ToolCall {
	toolName: string;
	args: unknown;
}

interface MainThread {
	binding: Binding;
	sessionId: string;
	startedAt: number;
	lastPromptAt: number;
	working: boolean;
	waitingForAsync: boolean;
	idleSince: number;
	turnStart: number;
	activityOverride?: string;
	tools: Map<string, ToolCall>;
	model?: string;
	effort?: string;
	project?: string;
	tokens: number;
	idleChecks: number;
}

interface Binding {
	id: number;
	pi: OmpExtensionApi;
	kind?: "main" | "sub";
	ignored?: boolean;
	thread?: MainThread;
	owner?: MainThread;
	running?: boolean;
	ctx?: OmpContext;
	toolSeq: number;
}

export interface TrackerOptions {
	env?: NodeJS.ProcessEnv;
	pid?: number;
	beatMs?: number;
	publishDelayMs?: number;
	startDaemon?: boolean;
	now?: () => number;
}

export class Tracker {
	private readonly env: NodeJS.ProcessEnv;
	private readonly pid: number;
	private readonly beatMs: number;
	private readonly publishDelayMs: number;
	private readonly startDaemon: boolean;
	private readonly now: () => number;
	private readonly bindings = new Map<number, Binding>();
	private readonly threads = new Map<number, MainThread>();
	private nextBinding = 1;
	private ticker?: ReturnType<typeof setInterval>;
	private pendingPublish?: ReturnType<typeof setTimeout>;
	private publishing = false;
	private publishAgain = false;
	private lastDaemonSpawn = 0;
	private lastDaemonError = "";
	private notifiedMissingId = false;
	private notifiedInvalidId = false;
	private lastSettings?: Settings;

	constructor(options: TrackerOptions = {}) {
		this.env = options.env ?? process.env;
		this.pid = options.pid ?? process.pid;
		this.beatMs = options.beatMs ?? 3000;
		this.publishDelayMs = options.publishDelayMs ?? 40;
		this.startDaemon = options.startDaemon !== false;
		this.now = options.now ?? Date.now;
	}

	attach(pi: OmpExtensionApi): void {
		// Restricted task/eval children may re-import the extension in a worker thread. They share
		// process.pid with the main thread and must never overwrite or delete its session file;
		// the main thread already counts them through its async-job snapshot.
		if (!isMainThread) return;
		const binding: Binding = { id: this.nextBinding++, pi, toolSeq: 0 };
		this.bindings.set(binding.id, binding);

		const on = (event: string, handler: (event: Record<string, unknown>, ctx: OmpContext) => void): void => {
			pi.on(event, (rawEvent, ctx) => {
				try {
					if (!ctx || typeof ctx !== "object") return;
					binding.ctx = ctx;
					this.identify(binding, ctx);
					handler(asRecord(rawEvent) ?? {}, ctx);
					this.schedulePublish();
				} catch (error) {
					this.log(`handler ${event} failed: ${error instanceof Error ? error.message : String(error)}`);
				}
			});
		};

		on("session_start", (_event, ctx) => this.sessionStarted(binding, ctx));
		on("session_switch", (_event, ctx) => this.sessionSwitched(binding, ctx));
		on("session_branch", (_event, ctx) => this.sessionSwitched(binding, ctx));
		on("input", (event, ctx) => this.input(binding, event, ctx));
		on("before_agent_start", (event, ctx) => this.beforeAgentStart(binding, event, ctx));
		on("agent_start", (_event, ctx) => this.agentStarted(binding, ctx));
		on("tool_execution_start", (event, ctx) => this.toolStarted(binding, event, ctx));
		on("tool_execution_end", (event, ctx) => this.toolEnded(binding, event, ctx));
		on("message_end", (event, ctx) => this.messageEnded(binding, event, ctx));
		on("turn_end", (_event, ctx) => this.syncThread(binding, ctx));
		on("agent_end", (event, ctx) => this.agentEnded(binding, event, ctx));
		on("auto_compaction_start", (_event, ctx) => this.setOverride(binding, ctx, "Compacting context"));
		on("auto_compaction_end", (_event, ctx) => this.setOverride(binding, ctx, undefined));
		on("auto_retry_start", (_event, ctx) => this.setOverride(binding, ctx, "Retrying after an error"));
		on("auto_retry_end", (_event, ctx) => this.setOverride(binding, ctx, undefined));
		on("session_shutdown", (_event, ctx) => this.sessionShutdown(binding, ctx));

		pi.registerCommand("discord-rpc", {
			description: "Discord Rich Presence: status | on | off | id <application_id> | name <text|reset>",
			handler: (args, ctx) => this.command(args, ctx),
		});
	}

	private identify(binding: Binding, ctx: OmpContext): void {
		if (binding.kind === undefined) {
			const kind = ctx.agent?.kind === "sub" ? "sub" : "main";
			binding.kind = kind;
			if (kind === "sub") {
				binding.ignored = ctx.agent?.id === "advisor" || ctx.agent?.name === "advisor";
				binding.owner = this.latestMainThread();
			}
		}
	}

	private sessionIdOf(ctx: OmpContext, binding: Binding): string {
		try {
			const id = ctx.sessionManager?.getSessionId?.();
			if (typeof id === "string" && id.length > 0) return id;
		} catch {}
		return `binding-${binding.id}`;
	}

	private sessionStarted(binding: Binding, ctx: OmpContext): void {
		if (binding.kind === "sub") {
			binding.owner ??= this.latestMainThread();
			return;
		}
		if (binding.thread) {
			this.syncThread(binding, ctx);
			return;
		}
		const now = this.now();
		const thread: MainThread = {
			binding,
			sessionId: this.sessionIdOf(ctx, binding),
			startedAt: now,
			lastPromptAt: 0,
			working: false,
			waitingForAsync: false,
			idleSince: now,
			turnStart: 0,
			tools: new Map(),
			// Count the whole session: turns from before the plugin loaded are read from the session history.
			tokens: this.historyTokens(ctx),
			idleChecks: 0,
		};
		binding.thread = thread;
		binding.owner = thread;
		this.threads.set(binding.id, thread);
		this.syncThread(binding, ctx);
		this.ensureTicker();
		this.schedulePublish();
	}

	private sessionSwitched(binding: Binding, ctx: OmpContext): void {
		if (binding.kind !== "main" || !binding.thread) return;
		const thread = binding.thread;
		const now = this.now();
		thread.sessionId = this.sessionIdOf(ctx, binding);
		thread.startedAt = now;
		thread.idleSince = now;
		thread.lastPromptAt = 0;
		thread.working = false;
		thread.waitingForAsync = false;
		thread.turnStart = 0;
		thread.activityOverride = undefined;
		thread.tools.clear();
		thread.tokens = this.historyTokens(ctx);
		thread.idleChecks = 0;
		this.syncThread(binding, ctx);
	}

	private input(binding: Binding, event: Record<string, unknown>, ctx: OmpContext): void {
		if (binding.kind !== "main" || !binding.thread) return;
		const value = asString(event.text);
		if (!value || value.trim().length === 0) return;
		binding.thread.lastPromptAt = this.now();
		this.syncThread(binding, ctx);
	}

	private beforeAgentStart(binding: Binding, event: Record<string, unknown>, ctx: OmpContext): void {
		if (binding.kind !== "main" || !binding.thread) return;
		if (event.reason === "revive") return;
		const thread = binding.thread;
		const now = this.now();
		thread.working = true;
		thread.waitingForAsync = false;
		thread.idleChecks = 0;
		if (!thread.turnStart) thread.turnStart = now;
		thread.lastPromptAt = now;
		this.syncThread(binding, ctx);
	}

	private agentStarted(binding: Binding, ctx: OmpContext): void {
		const now = this.now();
		if (binding.kind === "sub") {
			if (!binding.ignored) binding.running = true;
			return;
		}
		const thread = binding.thread;
		if (!thread) return;
		thread.working = true;
		thread.waitingForAsync = false;
		thread.idleChecks = 0;
		if (!thread.turnStart) thread.turnStart = now;
		this.syncThread(binding, ctx);
	}

	private toolStarted(binding: Binding, event: Record<string, unknown>, ctx: OmpContext): void {
		if (binding.kind !== "main" || !binding.thread) return;
		const thread = binding.thread;
		const now = this.now();
		if (!thread.working) {
			thread.working = true;
			thread.turnStart = now;
		}
		const key = asString(event.toolCallId) || `tool-${++binding.toolSeq}`;
		thread.tools.set(key, { toolName: asString(event.toolName) ?? "tool", args: event.args });
		this.syncThread(binding, ctx);
	}

	private toolEnded(binding: Binding, event: Record<string, unknown>, ctx: OmpContext): void {
		if (binding.kind !== "main" || !binding.thread) return;
		const thread = binding.thread;
		const key = asString(event.toolCallId);
		if (key && thread.tools.has(key)) {
			thread.tools.delete(key);
		} else {
			const keys = [...thread.tools.keys()];
			const last = keys[keys.length - 1];
			if (last) thread.tools.delete(last);
		}
		this.syncThread(binding, ctx);
	}

	private messageEnded(binding: Binding, event: Record<string, unknown>, ctx: OmpContext): void {
		const message = asRecord(event.message);
		if (!message || message.role !== "assistant") return;
		// Total usage including cache reads: input + output + cache writes + cache reads.
		const total = usageTotal(message.usage);
		if (total <= 0) return;
		const owner = binding.kind === "main" ? binding.thread : binding.owner;
		if (!owner) return;
		owner.tokens += total;
		this.syncThread(binding, ctx);
	}

	/** Sums assistant usage already recorded in the session history (everything before the plugin loaded). */
	private historyTokens(ctx: OmpContext): number {
		let entries: unknown;
		try {
			entries = ctx.sessionManager?.getEntries?.();
		} catch {
			return 0;
		}
		if (!Array.isArray(entries)) return 0;
		let total = 0;
		for (const raw of entries) {
			const entry = asRecord(raw);
			if (!entry || entry.type !== "message") continue;
			const message = asRecord(entry.message);
			if (!message || message.role !== "assistant") continue;
			total += usageTotal(message.usage);
		}
		return Math.round(total);
	}

	private agentEnded(binding: Binding, event: Record<string, unknown>, _ctx: OmpContext): void {
		const willContinue = event.willContinue === true;
		const awaiting = event.awaitingAsyncWork === true;
		if (binding.kind === "sub") {
			if (!willContinue || awaiting) binding.running = false;
			return;
		}
		const thread = binding.thread;
		if (!thread) return;
		// A non-terminal settle (automatic continuation) keeps the session working.
		if (willContinue && !awaiting) return;
		const now = this.now();
		thread.working = false;
		thread.idleChecks = 0;
		thread.idleSince = now;
		thread.turnStart = 0;
		thread.activityOverride = undefined;
		thread.tools.clear();
		thread.waitingForAsync = awaiting;
	}

	private setOverride(binding: Binding, ctx: OmpContext, override: string | undefined): void {
		if (binding.kind !== "main" || !binding.thread) return;
		binding.thread.activityOverride = override;
		this.syncThread(binding, ctx);
	}

	private sessionShutdown(binding: Binding, _ctx: OmpContext): void {
		this.bindings.delete(binding.id);
		if (binding.kind === "main" && binding.thread) {
			this.threads.delete(binding.id);
			binding.thread = undefined;
			binding.owner = undefined;
			if (this.threads.size === 0) {
				this.stopTicker();
				this.clearPendingPublish();
				removeFile(sessionFile(this.pid, this.env));
				return;
			}
			this.schedulePublish();
		}
	}

	private latestMainThread(): MainThread | undefined {
		let best: MainThread | undefined;
		for (const thread of this.threads.values()) {
			if (!best) {
				best = thread;
				continue;
			}
			const a = Math.max(thread.lastPromptAt, thread.startedAt);
			const b = Math.max(best.lastPromptAt, best.startedAt);
			if (a >= b) best = thread;
		}
		return best;
	}

	private syncThread(binding: Binding, ctx: OmpContext): void {
		const thread = binding.thread ?? binding.owner;
		if (!thread) return;
		const model = modelLabel(ctx.model);
		if (model) thread.model = model;
		const project = projectNameFromCwd(ctx.cwd);
		if (project) thread.project = project;
		const effort = this.thinkingLevel(binding);
		if (effort !== undefined) thread.effort = effort;
	}

	private thinkingLevel(binding: Binding): string | undefined {
		try {
			const level = binding.pi.getThinkingLevel?.();
			return typeof level === "string" && level.length > 0 ? level : undefined;
		} catch {
			return undefined;
		}
	}

	private ensureTicker(): void {
		if (this.ticker) return;
		this.ticker = setInterval(() => {
			this.beat();
		}, this.beatMs);
		this.ticker.unref?.();
	}

	private stopTicker(): void {
		clearInterval(this.ticker);
		this.ticker = undefined;
	}

	private clearPendingPublish(): void {
		clearTimeout(this.pendingPublish);
		this.pendingPublish = undefined;
	}

	private schedulePublish(delayMs: number = this.publishDelayMs): void {
		if (this.pendingPublish) return;
		this.pendingPublish = setTimeout(() => {
			this.pendingPublish = undefined;
			void this.publish();
		}, delayMs);
		this.pendingPublish.unref?.();
	}

	/** Heartbeat: notices runs that ended without an event, refreshes the state file's timestamp. */
	private beat(): void {
		const now = this.now();
		for (const thread of this.threads.values()) {
			if (!thread.working) continue;
			let idle = false;
			try {
				idle = thread.binding.ctx?.isIdle?.() === true;
			} catch {}
			if (!idle || thread.tools.size > 0) {
				thread.idleChecks = 0;
				continue;
			}
			thread.idleChecks += 1;
			if (thread.idleChecks >= 3) {
				thread.working = false;
				thread.idleChecks = 0;
				thread.idleSince = now;
				thread.turnStart = 0;
				thread.tools.clear();
				thread.activityOverride = undefined;
			}
		}
		void this.publish();
	}

	/** Runs a publish pass now; tests and the command handler use it to observe effects deterministically. */
	async flush(): Promise<void> {
		this.clearPendingPublish();
		await this.publish();
	}

	/** Stops timers and forgets all bindings (used when a process tears the extension down). */
	dispose(): void {
		this.stopTicker();
		this.clearPendingPublish();
		this.threads.clear();
		this.bindings.clear();
	}

	private async publish(): Promise<void> {
		if (this.publishing) {
			this.publishAgain = true;
			return;
		}
		this.publishing = true;
		try {
			const threads = [...this.threads.values()];
			if (threads.length === 0) {
				removeFile(sessionFile(this.pid, this.env));
				return;
			}
			const now = this.now();
			const cwd = typeof threads[0]?.binding.ctx?.cwd === "string" ? (threads[0].binding.ctx.cwd as string) : process.cwd();
			const settings = await loadSettings(cwd, this.env);
			this.lastSettings = settings;
			this.notifyMissingClientId(threads, settings);
			if (!settings.enabled || !isValidClientId(settings.clientId)) {
				removeFile(sessionFile(this.pid, this.env));
				return;
			}
			const payload: SessionFile = {
				pid: this.pid,
				version: VERSION,
				at: now,
				settings,
				threads: threads.map(thread => this.snapshotThread(thread, settings, now)),
				subagents: this.runningSubagents(),
			};
			writeJsonAtomic(sessionFile(this.pid, this.env), payload);
			this.ensureDaemon(now);
		} catch (error) {
			this.log(`publish failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			this.publishing = false;
			if (this.publishAgain) {
				this.publishAgain = false;
				this.schedulePublish(20);
			}
		}
	}

	private snapshotThread(thread: MainThread, settings: Settings, _now: number): SessionThread {
		let activity: string;
		if (thread.working) {
			if (thread.activityOverride) activity = thread.activityOverride;
			else if (thread.tools.size > 0) {
				const tool = [...thread.tools.values()][thread.tools.size - 1]!;
				activity = describeToolActivity(tool.toolName, tool.args, settings.showFiles);
			} else activity = "Thinking";
		} else {
			activity = thread.waitingForAsync ? "Waiting for background work" : "Idle";
		}
		return {
			startedAt: thread.startedAt,
			lastPromptAt: thread.lastPromptAt,
			working: thread.working,
			activity,
			idleSince: thread.idleSince,
			model: thread.model,
			effort: thread.effort,
			project: thread.project,
			tokens: thread.tokens > 0 ? Math.round(thread.tokens) : undefined,
		};
	}

	private runningSubagents(): number {
		let tracked = 0;
		for (const binding of this.bindings.values()) {
			if (binding.kind === "sub" && !binding.ignored && binding.running) tracked += 1;
		}
		let jobs = 0;
		for (const thread of this.threads.values()) {
			const ctx = thread.binding.ctx;
			if (!ctx || typeof ctx.getAsyncJobSnapshot !== "function") continue;
			try {
				const snapshot = asRecord(ctx.getAsyncJobSnapshot());
				const running = snapshot?.running;
				if (!Array.isArray(running)) continue;
				const tasks = running.filter(job => asRecord(job)?.type === "task").length;
				jobs = Math.max(jobs, tasks);
			} catch {}
		}
		return Math.max(tracked, jobs);
	}

	private notifyMissingClientId(threads: MainThread[], settings: Settings): void {
		const valid = isValidClientId(settings.clientId);
		if (valid) {
			this.notifiedMissingId = false;
			this.notifiedInvalidId = false;
			return;
		}
		if (!settings.enabled) return;
		const ctx = threads[0]?.binding.ctx;
		if (!ctx?.hasUI) return;
		const ui = ctx.ui;
		if (!ui || typeof ui.notify !== "function") return;
		if (settings.clientId.length > 0) {
			if (this.notifiedInvalidId) return;
			this.notifiedInvalidId = true;
			ui.notify(
				"Discord RPC: client_id must be the 17-20 digit Discord application ID from discord.com/developers/applications.",
				"warning",
			);
		} else {
			if (this.notifiedMissingId) return;
			this.notifiedMissingId = true;
			ui.notify(
				"Discord RPC has no Discord application ID. Set one with /discord-rpc id <ID> or the Tern command “Discord RPC: Set application ID…”.",
				"warning",
			);
		}
	}

	private ensureDaemon(now: number): void {
		if (!this.startDaemon) return;
		const lock = readJsonFile<LockInfo>(lockFile(this.env));
		if (lock && lock.pid !== this.pid && isProcessAlive(lock.pid) && now - lock.at < LOCK_STALE_MS) return;
		if (now - this.lastDaemonSpawn < 3000) return;
		this.lastDaemonSpawn = now;
		const daemonPath = this.daemonPath();
		if (!daemonPath) {
			this.log("daemon script not found");
			return;
		}
		try {
			// omp is a Bun-compiled binary: BUN_BE_BUN=1 makes process.execPath run the TypeScript daemon.
			const child = spawn(process.execPath, [daemonPath], {
				cwd: os.homedir(),
				detached: true,
				env: { ...this.env, BUN_BE_BUN: "1" },
				stdio: "ignore",
				windowsHide: true,
			});
			child.on("error", (error: Error) => {
				this.log(`daemon spawn failed: ${error.message}`);
			});
			child.unref();
		} catch (error) {
			this.log(`daemon spawn failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private daemonPath(): string | undefined {
		for (const name of ["daemon.ts", "daemon.js"]) {
			try {
				const url = new URL(`./${name}`, import.meta.url);
				url.search = "";
				url.hash = "";
				const resolved = fileURLToPath(url);
				if (fs.existsSync(resolved)) return resolved;
			} catch {}
		}
		return undefined;
	}

	private async command(args: string, ctx: OmpContext): Promise<void> {
		const ui = ctx.ui;
		const notify = (message: string, level: "info" | "warning" | "error" = "info"): void => {
			try {
				ui?.notify?.(message, level);
			} catch {}
		};
		const rawArgs = String(args ?? "").trim();
		const parts = rawArgs.split(/\s+/).filter(Boolean);
		const action = (parts[0] ?? "status").toLowerCase();
		const cwd = typeof ctx.cwd === "string" ? ctx.cwd : process.cwd();
		try {
			if (action === "name") {
				const rest = rawArgs.slice(parts[0]!.length).trim();
				if (rest.length === 0) {
					// Bare `name` toggles the two usual labels (omp <-> Tern).
					const current = await loadSettings(cwd, this.env);
					const next = current.appName.toLowerCase() === "tern" ? "omp" : "Tern";
					writeSharedConfig({ app_name: next }, this.env);
					await this.publish();
					notify(`Discord Rich Presence display name switched to ${next}.`, "info");
					return;
				}
				if (rest.toLowerCase() === "reset" || rest.toLowerCase() === "default") {
					writeSharedConfig({ app_name: undefined }, this.env);
					await this.publish();
					notify("Discord Rich Presence display name reset to default (omp).", "info");
					return;
				}
				const name = rest.replace(/\s+/g, " ");
				if (name.length > 64) {
					notify("Usage: /discord-rpc name <display name, up to 64 characters>", "error");
					return;
				}
				writeSharedConfig({ app_name: name }, this.env);
				await this.publish();
				notify(`Discord Rich Presence display name saved (${name}).`, "info");
				return;
			}
			if (action === "on" || action === "off" || action === "enable" || action === "disable") {
				const enabled = action === "on" || action === "enable";
				writeSharedConfig({ enabled }, this.env);
				this.notifiedMissingId = false;
				this.notifiedInvalidId = false;
				await this.publish();
				notify(
					enabled
						? "Discord Rich Presence on — applies within a few seconds."
						: "Discord Rich Presence off — applies within a few seconds.",
				);
				return;
			}
			if (action === "id" || action === "client-id") {
				const id = (parts[1] ?? "").trim();
				if (!isValidClientId(id)) {
					notify("Usage: /discord-rpc id <17-20 digit Discord application ID>", "error");
					return;
				}
				writeSharedConfig({ client_id: id }, this.env);
				this.notifiedMissingId = false;
				this.notifiedInvalidId = false;
				await this.publish();
				notify(`Discord Rich Presence application ID saved (${id}).`, "info");
				return;
			}
			if (action === "status") {
				const settings = await loadSettings(cwd, this.env);
				const state = readPublishedState(this.env);
				const fresh = state && typeof state.updatedAt === "number" && this.now() - state.updatedAt <= 15000;
				if (!settings.enabled) {
					notify("Discord Rich Presence is off. Turn it on with /discord-rpc on.", "info");
					return;
				}
				if (!isValidClientId(settings.clientId)) {
					notify(
						"Discord Rich Presence has no Discord application ID. Create one at discord.com/developers/applications, then run /discord-rpc id <ID>.",
						"warning",
					);
					return;
				}
				if (fresh && state.active && state.connected) {
					notify(`Discord Rich Presence: connected — ${state.details}${state.state ? ` · ${state.state}` : ""}`, "info");
					return;
				}
				if (fresh && state.active) {
					notify(
						`Discord Rich Presence: enabled, not connected to Discord${state.error ? ` (${state.error})` : ""}. Open the Discord desktop app on this computer.`,
						"warning",
					);
					return;
				}
				notify("Discord Rich Presence: enabled; waiting for the Discord daemon to publish.", "info");
				return;
			}
			notify("Usage: /discord-rpc [status | on | off | id <application_id> | name <text|reset>]", "info");
		} catch (error) {
			this.log(`command failed: ${error instanceof Error ? error.message : String(error)}`);
			notify(`Discord Rich Presence error: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	}

	private log(message: string): void {
		if (message !== this.lastDaemonError) this.lastDaemonError = message;
		appendLog(message, this.env);
	}
}

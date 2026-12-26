// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
// Shared file layout between omp processes (session files) and the Discord daemon
// (lock + published state read by the Tern widget):
//
//   ~/.omp/discord-rpc/
//     config.json          written by the Tern palette and `/discord-rpc` (client_id, enabled)
//     sessions/<pid>.json  one per omp process, rewritten on changes and heartbeats
//     daemon.lock          pid + heartbeat of the single daemon holding the Discord socket
//     state.json           last presence published, for the Tern widget and `/discord-rpc status`
//     rpc.log              short append-only diagnostics
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PresenceSettings, PresenceThread } from "./presence";

export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
	if (env.OMP_DISCORD_RPC_DIR) return env.OMP_DISCORD_RPC_DIR;
	return path.join(os.homedir(), env.PI_CONFIG_DIR || ".omp", "discord-rpc");
}

export function sessionsDir(env: NodeJS.ProcessEnv = process.env): string {
	return path.join(dataDir(env), "sessions");
}

export function sessionFile(pid: number = process.pid, env: NodeJS.ProcessEnv = process.env): string {
	return path.join(sessionsDir(env), `${pid}.json`);
}

export function stateFile(env: NodeJS.ProcessEnv = process.env): string {
	return path.join(dataDir(env), "state.json");
}

export function lockFile(env: NodeJS.ProcessEnv = process.env): string {
	return path.join(dataDir(env), "daemon.lock");
}

export function configFile(env: NodeJS.ProcessEnv = process.env): string {
	return path.join(dataDir(env), "config.json");
}

export function logFile(env: NodeJS.ProcessEnv = process.env): string {
	return path.join(dataDir(env), "rpc.log");
}

export interface SessionThread extends PresenceThread {}

export interface SessionFile {
	pid: number;
	version: string;
	/** Wall-clock ms of the last heartbeat; stale files belong to gone or suspended processes. */
	at: number;
	settings: PresenceSettings;
	threads: SessionThread[];
	subagents: number;
}

export interface PublishedState {
	pid: number;
	updatedAt: number;
	active: boolean;
	enabled: boolean;
	configured: boolean;
	connected: boolean;
	working: boolean;
	details: string;
	state: string;
	model: string;
	tokens: number;
	subagents: number;
	threads: number;
	error: string;
}

export interface LockInfo {
	pid: number;
	version: string;
	at: number;
}

export const SESSION_STALE_MS = 15_000;
export const LOCK_STALE_MS = 15_000;

const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
	Atomics.wait(SLEEP_CELL, 0, 0, ms);
}

/** Windows refuses rename/delete while another process reads the file; retry briefly. */
function withRetry<T>(action: () => T, attempts = 20): T {
	for (let left = attempts; ; left--) {
		try {
			return action();
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (left <= 1 || process.platform !== "win32" || !code || !["EACCES", "EBUSY", "EPERM", "ENOTEMPTY"].includes(code)) {
				throw error;
			}
			sleepSync(15);
		}
	}
}

export function readJsonFile<T>(file: string): T | undefined {
	try {
		const text = withRetry(() => fs.readFileSync(file, "utf8"));
		const value = JSON.parse(text);
		return value && typeof value === "object" ? (value as T) : undefined;
	} catch {
		return undefined;
	}
}

let tmpSeq = 0;

export function writeJsonAtomic(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
	try {
		fs.writeFileSync(tmp, JSON.stringify(value), "utf8");
		withRetry(() => fs.renameSync(tmp, file));
	} catch (error) {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {}
		throw error;
	}
}

export function removeFile(file: string): void {
	try {
		withRetry(() => fs.rmSync(file, { force: true }));
	} catch {}
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
	}
}

export interface ReadSessionsOptions {
	now?: number;
	staleMs?: number;
	isAlive?: (pid: number) => boolean;
	removeStale?: boolean;
	env?: NodeJS.ProcessEnv;
}

/** Fresh session files of live processes; stale or dead ones are pruned. */
export function readSessions(options: ReadSessionsOptions = {}): SessionFile[] {
	const now = options.now ?? Date.now();
	const staleMs = options.staleMs ?? SESSION_STALE_MS;
	const alive = options.isAlive ?? isProcessAlive;
	const removeStale = options.removeStale !== false;
	const dir = sessionsDir(options.env);
	let names: string[];
	try {
		names = fs.readdirSync(dir).filter(name => name.endsWith(".json"));
	} catch {
		return [];
	}
	const sessions: SessionFile[] = [];
	for (const name of names) {
		const file = path.join(dir, name);
		const value = readJsonFile<SessionFile>(file);
		const valid =
			value &&
			typeof value.pid === "number" &&
			typeof value.at === "number" &&
			Array.isArray(value.threads) &&
			value.settings &&
			typeof value.settings === "object";
		if (!valid) {
			if (removeStale) removeFile(file);
			continue;
		}
		const fresh = now - value.at <= staleMs;
		if (!fresh || !alive(value.pid)) {
			if (removeStale) removeFile(file);
			continue;
		}
		sessions.push(value);
	}
	return sessions;
}

export function readPublishedState(env: NodeJS.ProcessEnv = process.env): PublishedState | undefined {
	return readJsonFile<PublishedState>(stateFile(env));
}

/** Appends a diagnostic line, keeping the log under ~128 KiB. */
export function appendLog(message: string, env: NodeJS.ProcessEnv = process.env): void {
	try {
		const dir = dataDir(env);
		fs.mkdirSync(dir, { recursive: true });
		const file = logFile(env);
		try {
			if (fs.statSync(file).size > 128 * 1024) fs.writeFileSync(file, "", "utf8");
		} catch {}
		fs.appendFileSync(file, `${new Date().toISOString()} ${message}\n`, "utf8");
	} catch {}
}

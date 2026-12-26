// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
// Minimal client for the Discord desktop app's local RPC socket (Rich Presence over IPC).
// No dependencies: it speaks Discord's framed JSON protocol over the named pipe (Windows) or
// unix socket (macOS/Linux) that the running Discord desktop app listens on.
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const DiscordOp = {
	HANDSHAKE: 0,
	FRAME: 1,
	CLOSE: 2,
	PING: 3,
	PONG: 4,
} as const;

export interface DiscordActivityAssets {
	large_image?: string;
	large_text?: string;
	small_image?: string;
	small_text?: string;
}

export interface DiscordActivityButton {
	label: string;
	url: string;
}

/** The subset of Discord's SET_ACTIVITY activity payload used by this plugin. */
export interface DiscordActivity {
	name?: string;
	type?: number;
	details?: string;
	state?: string;
	timestamps?: { start?: number; end?: number };
	assets?: DiscordActivityAssets;
	buttons?: DiscordActivityButton[];
	instance?: boolean;
}

export class DiscordError extends Error {
	readonly fromDiscord: boolean;
	readonly code?: number;
	constructor(message: string, options: { fromDiscord?: boolean; code?: number } = {}) {
		super(message);
		this.name = "DiscordError";
		this.fromDiscord = options.fromDiscord === true;
		this.code = options.code;
	}
}

export interface DiscordConnectOptions {
	/** Overrides socket discovery; used by tests or a custom Discord install. */
	socketPaths?: string[];
	/** How long a single socket has to answer the handshake (default 3000 ms). */
	timeoutMs?: number;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	tmpdir?: string;
}

export interface DiscordConnection {
	readonly clientId: string;
	readonly isOpen: boolean;
	readonly lastError?: string;
	callbacks: { onClose?: (error?: Error) => void; onError?: (error: Error) => void };
	setActivity(activity: DiscordActivity | null): boolean;
	clearActivity(): boolean;
	close(): void;
}

/**
 * Candidate IPC endpoints, in the order Discord clients look them up.
 * `OMP_DISCORD_RPC_IPC_PATH` pins a single path (tests, unusual installs).
 */
export function discordSocketPaths(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	tmpdir: string = os.tmpdir(),
): string[] {
	if (env.OMP_DISCORD_RPC_IPC_PATH) return [env.OMP_DISCORD_RPC_IPC_PATH];
	if (platform === "win32") {
		return Array.from({ length: 10 }, (_, i) => `\\\\?\\pipe\\discord-ipc-${i}`);
	}
	const dirs: string[] = [];
	const add = (dir: string | undefined) => {
		if (dir && !dirs.includes(dir)) dirs.push(dir);
	};
	add(env.XDG_RUNTIME_DIR);
	add(env.TMPDIR);
	add(env.TMP);
	add(env.TEMP);
	add(tmpdir);
	add("/tmp");
	const join = platform === "win32" ? path.join : path.posix.join;
	const paths: string[] = [];
	for (const dir of dirs) {
		for (let i = 0; i < 10; i++) paths.push(join(dir, `discord-ipc-${i}`));
		if (platform === "linux") {
			// Flatpak and Snap wrappers put their sockets in sandboxed runtime directories.
			for (const sandbox of [
				"app/com.discordapp.Discord",
				"app/com.discordapp.DiscordCanary",
				"snap.discord",
				"snap.discord-canary",
			]) {
				for (let i = 0; i < 10; i++) paths.push(join(dir, sandbox, `discord-ipc-${i}`));
			}
		}
	}
	return paths;
}

const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export class DiscordIpc implements DiscordConnection {
	readonly clientId: string;
	readonly socketPath: string;
	callbacks: { onClose?: (error?: Error) => void; onError?: (error: Error) => void } = {};
	private readonly socket: net.Socket;
	private readonly readyPromise: Promise<void>;
	private resolveReady!: () => void;
	private rejectReady!: (error: Error) => void;
	private timer?: ReturnType<typeof setTimeout>;
	private buffer: Buffer = Buffer.alloc(0);
	private ready = false;
	private closed = false;
	private closeNotified = false;
	private errorMessage?: string;

	private constructor(clientId: string, socketPath: string, timeoutMs: number) {
		this.clientId = clientId;
		this.socketPath = socketPath;
		const ready = Promise.withResolvers<void>();
		this.readyPromise = ready.promise;
		this.resolveReady = ready.resolve;
		this.rejectReady = ready.reject;
		// The caller may reject the ready promise before awaiting it (socket errors race the await).
		this.readyPromise.catch(() => {});
		this.socket = net.createConnection(socketPath);
		this.timer = setTimeout(() => {
			if (!this.ready) this.fail(new DiscordError("Discord did not answer in time"));
		}, timeoutMs);
		this.timer.unref?.();

		this.socket.on("connect", () => {
			this.send(DiscordOp.HANDSHAKE, { v: 1, client_id: clientId });
		});
		this.socket.on("data", (chunk: Buffer) => this.receive(chunk));
		this.socket.on("error", (error: Error) => this.fail(error));
		this.socket.on("close", () => {
			clearTimeout(this.timer);
			if (!this.ready) {
				this.fail(new DiscordError("Discord closed the connection"));
			} else {
				this.markClosed(this.errorMessage ? new DiscordError(this.errorMessage) : undefined);
			}
		});
	}

	get isOpen(): boolean {
		return this.ready && !this.closed && !this.socket.destroyed;
	}

	get lastError(): string | undefined {
		return this.errorMessage;
	}

	static connect(clientId: string, options: DiscordConnectOptions = {}): Promise<DiscordIpc> {
		const paths = options.socketPaths ?? discordSocketPaths(options.env, options.platform, options.tmpdir);
		const timeoutMs = options.timeoutMs ?? 3000;
		const attempt = (index: number, lastError?: Error): Promise<DiscordIpc> => {
			if (index >= paths.length) {
				return Promise.reject(lastError ?? new DiscordError("Discord is not running"));
			}
			const ipc = new DiscordIpc(clientId, paths[index]!, timeoutMs);
			return ipc.readyPromise.then(
				() => ipc,
				(error: Error) => {
					// Discord answered and refused (for example an invalid Client ID); other sockets will not help.
					if (error instanceof DiscordError && error.fromDiscord) throw error;
					return attempt(index + 1, error);
				},
			);
		};
		return attempt(0);
	}

	setActivity(activity: DiscordActivity | null): boolean {
		if (!this.isOpen) return false;
		return this.send(DiscordOp.FRAME, {
			cmd: "SET_ACTIVITY",
			args: { pid: process.pid, activity },
			nonce: randomUUID(),
		});
	}

	clearActivity(): boolean {
		return this.setActivity(null);
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.closeNotified = true;
		clearTimeout(this.timer);
		this.timer = undefined;
		if (!this.ready) {
			this.ready = true;
			this.rejectReady(new DiscordError("Connection closed"));
		}
		try {
			this.socket.destroy();
		} catch {}
	}

	private markReady(): void {
		this.ready = true;
		clearTimeout(this.timer);
		this.timer = undefined;
		this.resolveReady();
	}

	private fail(error: Error): void {
		if (this.closed) return;
		this.errorMessage = error.message;
		if (this.ready) {
			this.markClosed(error);
			return;
		}
		this.closed = true;
		this.closeNotified = true;
		clearTimeout(this.timer);
		this.timer = undefined;
		try {
			this.socket.destroy();
		} catch {}
		this.rejectReady(error);
	}

	private markClosed(error?: Error): void {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.timer);
		this.timer = undefined;
		try {
			this.socket.destroy();
		} catch {}
		if (error) this.errorMessage = error.message;
		if (!this.closeNotified) {
			this.closeNotified = true;
			this.callbacks.onClose?.(error);
		}
	}

	private send(op: number, payload: unknown): boolean {
		if (this.closed || this.socket.destroyed || !this.socket.writable) return false;
		let body: Buffer;
		try {
			body = Buffer.from(JSON.stringify(payload), "utf8");
		} catch {
			return false;
		}
		const frame = Buffer.allocUnsafe(8 + body.length);
		frame.writeInt32LE(op, 0);
		frame.writeInt32LE(body.length, 4);
		body.copy(frame, 8);
		try {
			this.socket.write(frame);
			return true;
		} catch (error) {
			this.fail(error instanceof Error ? error : new DiscordError(String(error)));
			return false;
		}
	}

	private receive(chunk: Buffer): void {
		this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
		while (this.buffer.length >= 8) {
			const op = this.buffer.readInt32LE(0);
			const length = this.buffer.readInt32LE(4);
			if (length < 0 || length > MAX_FRAME_BYTES) {
				this.fail(new DiscordError("Discord sent an invalid frame"));
				return;
			}
			if (this.buffer.length < 8 + length) return;
			const raw = this.buffer.subarray(8, 8 + length).toString("utf8");
			this.buffer = this.buffer.subarray(8 + length);
			let payload: Record<string, unknown> = {};
			try {
				const parsed = raw.length > 0 ? JSON.parse(raw) : {};
				if (parsed && typeof parsed === "object") payload = parsed as Record<string, unknown>;
			} catch {
				this.callbacks.onError?.(new DiscordError("Discord sent invalid JSON"));
				continue;
			}
			this.dispatch(op, payload);
			if (this.closed) return;
		}
	}

	private dispatch(op: number, payload: Record<string, unknown>): void {
		if (op === DiscordOp.PING) {
			this.send(DiscordOp.PONG, payload);
			return;
		}
		if (op === DiscordOp.CLOSE) {
			const message =
				typeof payload.message === "string" && payload.message.length > 0
					? payload.message
					: "Discord closed the connection";
			const code = typeof payload.code === "number" ? payload.code : undefined;
			const error = new DiscordError(message, { fromDiscord: true, code });
			this.errorMessage = message;
			if (!this.ready) this.fail(error);
			else this.markClosed(error);
			return;
		}
		if (op !== DiscordOp.FRAME) return;
		const evt = typeof payload.evt === "string" ? payload.evt : typeof payload.event === "string" ? payload.event : undefined;
		if (evt === "READY") {
			if (!this.ready) this.markReady();
			return;
		}
		if (evt === "ERROR") {
			const data = payload.data && typeof payload.data === "object" ? (payload.data as Record<string, unknown>) : undefined;
			const message =
				(typeof data?.message === "string" && data.message) ||
				(typeof payload.message === "string" && payload.message) ||
				"Discord rejected the request";
			const code = typeof data?.code === "number" ? data.code : undefined;
			const error = new DiscordError(message, { fromDiscord: true, code });
			this.errorMessage = message;
			if (!this.ready) this.fail(error);
			else this.callbacks.onError?.(error);
		}
	}
}

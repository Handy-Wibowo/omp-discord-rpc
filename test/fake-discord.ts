// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
// Fake Discord desktop IPC server for tests: speaks Discord's framed protocol over a real
// socket (a unique Windows named pipe or a unix socket in a temp directory).
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { DiscordActivity } from "../src/discord";

export interface ReceivedFrame {
	op: number;
	payload: Record<string, unknown>;
}

export function temporarySocketPath(label = "fake"): string {
	if (process.platform === "win32") {
		return `\\\\?\\pipe\\omp-discord-rpc-${label}-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	}
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-discord-rpc-"));
	return path.join(dir, "discord-ipc-0");
}

export interface FakeDiscordOptions {
	path?: string;
	reject?: { code: number; message: string };
}

interface Waiter {
	predicate: () => boolean;
	resolve: () => void;
}

export class FakeDiscord {
	readonly path: string;
	readonly frames: ReceivedFrame[] = [];
	private readonly server: net.Server;
	private readonly sockets = new Set<net.Socket>();
	private readonly waiters: Waiter[] = [];
	private readonly reject?: { code: number; message: string };
	private connections = 0;
	private open = 0;

	constructor(server: net.Server, socketPath: string, reject?: { code: number; message: string }) {
		this.server = server;
		this.path = socketPath;
		this.reject = reject;
	}

	static async start(options: FakeDiscordOptions = {}): Promise<FakeDiscord> {
		const socketPath = options.path ?? temporarySocketPath();
		const server = net.createServer();
		const fake = new FakeDiscord(server, socketPath, options.reject);
		server.on("connection", socket => fake.accept(socket));
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		server.once("error", reject);
		server.listen(socketPath, () => {
			server.off("error", reject);
			resolve();
		});
		await promise;
		return fake;
	}

	get connectionCount(): number {
		return this.connections;
	}

	get openConnections(): number {
		return this.open;
	}

	get activities(): (DiscordActivity | null)[] {
		const out: (DiscordActivity | null)[] = [];
		for (const frame of this.frames) {
			if (frame.op !== 1 || frame.payload.cmd !== "SET_ACTIVITY") continue;
			const args = frame.payload.args;
			if (args && typeof args === "object" && "activity" in args) {
				out.push((args as { activity: DiscordActivity | null }).activity);
			}
		}
		return out;
	}

	get handshakes(): Record<string, unknown>[] {
		return this.frames.filter(frame => frame.op === 0).map(frame => frame.payload);
	}

	/** Resolves as soon as `predicate` holds; driven by frame and socket events, not by polling. */
	waitFor(predicate: () => boolean): Promise<void> {
		if (predicate()) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		this.waiters.push({ predicate, resolve });
		return promise;
	}

	sendPing(payload: Record<string, unknown> = {}): void {
		for (const socket of this.sockets) this.writeFrame(socket, 3, payload);
	}

	sendClose(code = 4000, message = "Invalid Client ID"): void {
		for (const socket of this.sockets) {
			this.writeFrame(socket, 2, { code, message });
			socket.end();
		}
	}

	sendError(message: string, code = 4000): void {
		for (const socket of this.sockets) {
			this.writeFrame(socket, 1, { cmd: "DISPATCH", evt: "ERROR", data: { code, message } });
		}
	}

	dropConnections(): void {
		for (const socket of this.sockets) socket.destroy();
	}

	async stop(): Promise<void> {
		for (const socket of this.sockets) socket.destroy();
		this.sockets.clear();
		const { promise, resolve } = Promise.withResolvers<void>();
		this.server.close(() => resolve());
		await promise;
	}

	private accept(socket: net.Socket): void {
		this.connections += 1;
		this.open += 1;
		this.sockets.add(socket);
		let buffer = Buffer.alloc(0);
		socket.on("error", () => {});
		socket.on("close", () => {
			if (this.sockets.delete(socket)) this.open -= 1;
			this.notifyWaiters();
		});
		socket.on("data", chunk => {
			buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
			while (buffer.length >= 8) {
				const op = buffer.readInt32LE(0);
				const length = buffer.readInt32LE(4);
				if (buffer.length < 8 + length) return;
				const raw = buffer.subarray(8, 8 + length).toString("utf8");
				buffer = buffer.subarray(8 + length);
				let payload: Record<string, unknown> = {};
				try {
					const parsed: unknown = raw.length > 0 ? JSON.parse(raw) : {};
					if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
				} catch {}
				this.frames.push({ op, payload });
				if (op === 0) this.onHandshake(socket, payload);
				this.notifyWaiters();
			}
		});
	}

	private onHandshake(socket: net.Socket, payload: Record<string, unknown>): void {
		if (this.reject) {
			this.writeFrame(socket, 2, this.reject);
			socket.end();
			return;
		}
		if (typeof payload.client_id !== "string") {
			this.writeFrame(socket, 2, { code: 4000, message: "Invalid Client ID" });
			socket.end();
			return;
		}
		// Split the READY frame across two writes to exercise reassembly.
		const body = Buffer.from(JSON.stringify({ cmd: "DISPATCH", evt: "READY", data: {} }), "utf8");
		const head = Buffer.alloc(8);
		head.writeInt32LE(1, 0);
		head.writeInt32LE(body.length, 4);
		socket.write(head);
		socket.write(body);
	}

	private notifyWaiters(): void {
		for (const waiter of [...this.waiters]) {
			if (!waiter.predicate()) continue;
			this.waiters.splice(this.waiters.indexOf(waiter), 1);
			waiter.resolve();
		}
	}

	private writeFrame(socket: net.Socket, op: number, payload: Record<string, unknown>): void {
		const body = Buffer.from(JSON.stringify(payload), "utf8");
		const head = Buffer.alloc(8);
		head.writeInt32LE(op, 0);
		head.writeInt32LE(body.length, 4);
		if (!socket.destroyed) socket.write(Buffer.concat([head, body]));
	}
}

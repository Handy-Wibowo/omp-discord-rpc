// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
import { afterEach, describe, expect, test } from "bun:test";
import { DiscordError, DiscordIpc, discordSocketPaths } from "../src/discord";
import { FakeDiscord, temporarySocketPath, type ReceivedFrame } from "./fake-discord";

const running: DiscordIpc[] = [];
const servers: FakeDiscord[] = [];

afterEach(async () => {
	for (const ipc of running.splice(0)) ipc.close();
	for (const server of servers.splice(0)) await server.stop();
});

function track(ipc: DiscordIpc): DiscordIpc {
	running.push(ipc);
	return ipc;
}

function framePid(frame: ReceivedFrame | undefined): number | undefined {
	const args = frame?.payload.args;
	if (args && typeof args === "object" && "pid" in args && typeof args.pid === "number") return args.pid;
	return undefined;
}

describe("discord socket discovery", () => {
	test("Windows tries ten discord-ipc named pipes", () => {
		const paths = discordSocketPaths({}, "win32");
		expect(paths.length).toBe(10);
		expect(paths[0]).toBe("\\\\?\\pipe\\discord-ipc-0");
		expect(paths[9]).toBe("\\\\?\\pipe\\discord-ipc-9");
	});

	test("Linux includes Flatpak and Snap sandboxes under XDG_RUNTIME_DIR", () => {
		const paths = discordSocketPaths({ XDG_RUNTIME_DIR: "/run/user/1000" }, "linux", "/tmp");
		expect(paths).toContain("/run/user/1000/discord-ipc-0");
		expect(paths).toContain("/run/user/1000/app/com.discordapp.Discord/discord-ipc-0");
		expect(paths).toContain("/run/user/1000/snap.discord/discord-ipc-0");
	});

	test("an explicit IPC path wins", () => {
		expect(discordSocketPaths({ OMP_DISCORD_RPC_IPC_PATH: "/custom/pipe" }, "linux")).toEqual(["/custom/pipe"]);
	});
});

describe("DiscordIpc", () => {
	test("handshakes, sets activity, answers ping and reports close", async () => {
		const server = await FakeDiscord.start();
		servers.push(server);
		const ipc = track(await DiscordIpc.connect("123456789012345678", { socketPaths: [server.path], timeoutMs: 1000 }));
		expect(ipc.isOpen).toBe(true);
		expect(server.handshakes[0]).toEqual({ v: 1, client_id: "123456789012345678" });

		const activity = {
			name: "omp",
			type: 0,
			details: "Thinking",
			state: "DeepSeek V4.1 Flash · max · 1.2K tokens",
			timestamps: { start: 1700000000000 },
			buttons: [{ label: "Oh My Pi", url: "https://github.com/can1357/oh-my-pi" }],
		};
		expect(ipc.setActivity(activity)).toBe(true);
		await server.waitFor(() => server.activities.length === 1);
		expect(server.activities[0]).toEqual(activity);
		const setActivityFrame = server.frames.find(frame => frame.payload.cmd === "SET_ACTIVITY");
		expect(framePid(setActivityFrame)).toBe(process.pid);
		expect(typeof setActivityFrame?.payload.nonce).toBe("string");

		expect(ipc.clearActivity()).toBe(true);
		await server.waitFor(() => server.activities.length === 2);
		expect(server.activities[1]).toBeNull();

		server.sendPing({ nonce: "p1" });
		await server.waitFor(() => server.frames.some(frame => frame.op === 4));
		const pong = server.frames.find(frame => frame.op === 4);
		expect(pong?.payload).toEqual({ nonce: "p1" });

		const closed = Promise.withResolvers<Error | undefined>();
		ipc.callbacks.onClose = error => closed.resolve(error);
		server.sendClose(4000, "User logged out");
		const error = await closed.promise;
		expect(error?.message).toBe("User logged out");
		expect(ipc.isOpen).toBe(false);
	});

	test("rejects when Discord is not running", async () => {
		const missing = temporarySocketPath("missing");
		await expect(DiscordIpc.connect("123456789012345678", { socketPaths: [missing], timeoutMs: 500 })).rejects.toThrow();
	});

	test("stops on a Discord refusal such as Invalid Client ID", async () => {
		const server = await FakeDiscord.start({ reject: { code: 4000, message: "Invalid Client ID" } });
		servers.push(server);
		let caught: unknown;
		try {
			await DiscordIpc.connect("123456789012345678", {
				socketPaths: [server.path, temporarySocketPath("second")],
				timeoutMs: 500,
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(DiscordError);
		if (!(caught instanceof DiscordError)) return;
		expect(caught.message).toBe("Invalid Client ID");
		expect(caught.fromDiscord).toBe(true);
		expect(server.connectionCount).toBe(1);
	});

	test("reports activity errors from Discord without closing", async () => {
		const server = await FakeDiscord.start();
		servers.push(server);
		const ipc = track(await DiscordIpc.connect("123456789012345678", { socketPaths: [server.path], timeoutMs: 1000 }));
		const errorEvent = Promise.withResolvers<Error>();
		ipc.callbacks.onError = error => errorEvent.resolve(error);
		server.sendError("bad activity");
		const error = await errorEvent.promise;
		expect(error.message).toBe("bad activity");
		expect(ipc.isOpen).toBe(true);
	});
});

// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadSettings, isValidClientId, writeSharedConfig, readSharedConfig, PLUGIN_NAME } from "../src/settings";

const tempDirs: string[] = [];

function tempEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-discord-rpc-settings-"));
	tempDirs.push(dir);
	return {
		OMP_DISCORD_RPC_DIR: dir,
		PI_CONFIG_DIR: ".omp-test-missing",
		...extra,
	};
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("client id validation", () => {
	test("accepts 17-20 digits and rejects everything else", () => {
		expect(isValidClientId("12345678901234567")).toBe(true);
		expect(isValidClientId("12345678901234567890")).toBe(true);
		expect(isValidClientId("123")).toBe(false);
		expect(isValidClientId("123456789012345678901")).toBe(false);
		expect(isValidClientId("12345678901234567a")).toBe(false);
		expect(isValidClientId(undefined)).toBe(false);
	});
});

describe("shared config file", () => {
	test("merges patches without dropping other keys", () => {
		const env = tempEnv();
		writeSharedConfig({ client_id: "123456789012345678" }, env);
		writeSharedConfig({ enabled: false }, env);
		expect(readSharedConfig(env)).toEqual({ client_id: "123456789012345678", enabled: false });
		writeSharedConfig({ enabled: true }, env);
		expect(readSharedConfig(env)).toEqual({ client_id: "123456789012345678", enabled: true });
	});

	test("ignores malformed files and values of the wrong type", () => {
		const env = tempEnv();
		fs.mkdirSync(env.OMP_DISCORD_RPC_DIR!, { recursive: true });
		fs.writeFileSync(path.join(env.OMP_DISCORD_RPC_DIR!, "config.json"), "{nope");
		expect(readSharedConfig(env)).toEqual({});
		fs.writeFileSync(path.join(env.OMP_DISCORD_RPC_DIR!, "config.json"), JSON.stringify({ enabled: "nope", client_id: 42 }));
		expect(readSharedConfig(env)).toEqual({});
	});
});

describe("loadSettings precedence", () => {
	test("defaults when nothing is configured", async () => {
		const settings = await loadSettings(process.cwd(), tempEnv());
		expect(settings).toMatchObject({
			enabled: true,
			clientId: "",
			appName: "omp",
			showProject: false,
			showModel: true,
			showTokens: true,
			showEffort: true,
			showButtons: true,
			showFiles: false,
			shortModel: true,
			largeImage: "https://raw.githubusercontent.com/Handy-Wibowo/omp-discord-rpc/main/assets/icon.png",
		});
	});

	test("shared config overrides defaults and env overrides shared config", async () => {
		const env = tempEnv();
		writeSharedConfig({ client_id: "111111111111111111", enabled: false }, env);
		const shared = await loadSettings(process.cwd(), env);
		expect(shared.clientId).toBe("111111111111111111");
		expect(shared.enabled).toBe(false);

		const envWithOverride = { ...env, OMP_DISCORD_RPC_CLIENT_ID: "222222222222222222", OMP_DISCORD_RPC_ENABLED: "1" };
		const overridden = await loadSettings(process.cwd(), envWithOverride);
		expect(overridden.clientId).toBe("222222222222222222");
		expect(overridden.enabled).toBe(true);
	});

	test("shared app_name overrides the default and env overrides it", async () => {
		const env = tempEnv();
		writeSharedConfig({ app_name: "Tern" }, env);
		expect((await loadSettings(process.cwd(), env)).appName).toBe("Tern");
		writeSharedConfig({ app_name: undefined }, env);
		expect((await loadSettings(process.cwd(), env)).appName).toBe("omp");
		writeSharedConfig({ app_name: "Tern" }, env);
		const overridden = await loadSettings(process.cwd(), { ...env, OMP_DISCORD_RPC_APP_NAME: "env-omp" });
		expect(overridden.appName).toBe("env-omp");
	});

	test("shared large_image overrides plugin config and default, and empty hides it", async () => {
		const env = tempEnv();
		writeSharedConfig({ large_image: "https://example.com/icon.png" }, env);
		expect((await loadSettings(process.cwd(), env)).largeImage).toBe("https://example.com/icon.png");
		writeSharedConfig({ large_image: "asset_key" }, env);
		expect((await loadSettings(process.cwd(), env)).largeImage).toBe("asset_key");
		writeSharedConfig({ large_image: "" }, env);
		expect((await loadSettings(process.cwd(), env)).largeImage).toBe("");
		writeSharedConfig({ large_image: undefined }, env);
		expect((await loadSettings(process.cwd(), env)).largeImage).toBe(
			"https://raw.githubusercontent.com/Handy-Wibowo/omp-discord-rpc/main/assets/icon.png",
		);
	});

	test("reads plugin settings from a lockfile when the omp loader is unavailable", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-discord-rpc-home-"));
		tempDirs.push(dir);
		const lockDir = path.join(dir, ".omp-test-missing", "plugins");
		fs.mkdirSync(lockDir, { recursive: true });
		fs.writeFileSync(
			path.join(lockDir, "omp-plugins.lock.json"),
			JSON.stringify({
				plugins: {},
				settings: {
					[PLUGIN_NAME]: {
						client_id: "333333333333333333",
						app_name: "my omp",
						show_project: true,
						show_files: true,
						show_tokens: false,
						large_image: "",
					},
				},
			}),
		);
		// readPluginSettings uses os.homedir(); point it at our temp home via HOME/USERPROFILE.
		const env = {
			OMP_DISCORD_RPC_DIR: path.join(dir, "data"),
			PI_CONFIG_DIR: ".omp-test-missing",
			HOME: dir,
			USERPROFILE: dir,
		};
		const settings = await loadSettings(process.cwd(), env);
		expect(settings.clientId).toBe("333333333333333333");
		expect(settings.appName).toBe("my omp");
		expect(settings.showProject).toBe(true);
		expect(settings.showFiles).toBe(true);
		expect(settings.showTokens).toBe(false);
		expect(settings.largeImage).toBe("");
		expect(settings.shortModel).toBe(true);
	});
});

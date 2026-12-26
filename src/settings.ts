// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
// Settings resolution: environment > shared config.json (Tern palette / slash commands) > omp plugin config > defaults.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PresenceSettings } from "./presence";
import { configFile, readJsonFile, writeJsonAtomic } from "./state";

export const PLUGIN_NAME = "omp-discord-rpc";
export const DEFAULT_LARGE_IMAGE =
	"https://raw.githubusercontent.com/Handy-Wibowo/omp-discord-rpc/main/assets/icon.png";

export interface Settings extends PresenceSettings {
	showFiles: boolean;
}

export interface SharedConfig {
	client_id?: string;
	enabled?: boolean;
	app_name?: string;
	large_image?: string;
}

export const DEFAULT_SETTINGS: Settings = {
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
	largeImage: DEFAULT_LARGE_IMAGE,
};

export function isValidClientId(value: unknown): value is string {
	return typeof value === "string" && /^\d{17,20}$/.test(value.trim());
}

function asBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return value !== 0;
	if (typeof value === "string") {
		const text = value.trim().toLowerCase();
		if (["1", "true", "yes", "on"].includes(text)) return true;
		if (["0", "false", "no", "off"].includes(text)) return false;
	}
	return undefined;
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value.trim() : undefined;
}

function firstNonEmpty(...values: (string | undefined)[]): string | undefined {
	for (const value of values) {
		if (value !== undefined && value.length > 0) return value;
	}
	return undefined;
}

export function readSharedConfig(env: NodeJS.ProcessEnv = process.env): SharedConfig {
	const raw = readJsonFile<Record<string, unknown>>(configFile(env));
	if (!raw) return {};
	const out: SharedConfig = {};
	const clientId = asString(raw.client_id);
	if (clientId !== undefined) out.client_id = clientId;
	const enabled = asBoolean(raw.enabled);
	if (enabled !== undefined) out.enabled = enabled;
	const appName = asString(raw.app_name);
	if (appName !== undefined && appName.length > 0) out.app_name = appName;
	const largeImage = asString(raw.large_image);
	if (largeImage !== undefined) out.large_image = largeImage;
	return out;
}

/** Merges `patch` into `<dataDir>/config.json`; returns the merged file contents. */
export function writeSharedConfig(patch: SharedConfig, env: NodeJS.ProcessEnv = process.env): SharedConfig {
	const file = configFile(env);
	const raw = readJsonFile<Record<string, unknown>>(file) ?? {};
	const merged: Record<string, unknown> = { ...raw };
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) delete merged[key];
		else merged[key] = value;
	}
	writeJsonAtomic(file, merged);
	return readSharedConfig(env);
}

async function readPluginSettings(cwd: string, env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
	// Dynamic on purpose: this host subpath only resolves inside omp; the daemon and bun tests skip it.
	const loader: unknown = await import("@oh-my-pi/pi-coding-agent/extensibility/plugins/loader").catch(() => undefined);
	const getPluginSettings =
		loader && typeof loader === "object" && "getPluginSettings" in loader ? loader.getPluginSettings : undefined;
	if (typeof getPluginSettings === "function") {
		try {
			const saved: unknown = await (getPluginSettings as (plugin: string, cwd: string) => Promise<unknown>)(PLUGIN_NAME, cwd);
			if (saved && typeof saved === "object") return saved as Record<string, unknown>;
		} catch {}
	}
	// Outside omp (or if the host subpath moved): read the plugin lockfile directly.
	try {
		const home = env.USERPROFILE || env.HOME || os.homedir();
		const userLock = path.join(home, env.PI_CONFIG_DIR || ".omp", "plugins", "omp-plugins.lock.json");
		const lock = readJsonFile<{ settings?: Record<string, Record<string, unknown>> }>(userLock);
		const saved = lock?.settings?.[PLUGIN_NAME];
		if (saved && typeof saved === "object") return saved;
	} catch {}
	return {};
}

export async function loadSettings(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<Settings> {
	const shared = readSharedConfig(env);
	const plugin = await readPluginSettings(cwd, env);

	const clientId = firstNonEmpty(asString(env.OMP_DISCORD_RPC_CLIENT_ID), shared.client_id, asString(plugin.client_id)) ?? "";

	const enabled =
		asBoolean(env.OMP_DISCORD_RPC_ENABLED) ??
		shared.enabled ??
		asBoolean(plugin.enabled) ??
		DEFAULT_SETTINGS.enabled;

	const showProject = asBoolean(plugin.show_project) ?? DEFAULT_SETTINGS.showProject;
	const showModel = asBoolean(plugin.show_model) ?? DEFAULT_SETTINGS.showModel;
	const showTokens = asBoolean(plugin.show_tokens) ?? DEFAULT_SETTINGS.showTokens;
	const showEffort = asBoolean(plugin.show_effort) ?? DEFAULT_SETTINGS.showEffort;
	const showButtons = asBoolean(plugin.show_buttons) ?? DEFAULT_SETTINGS.showButtons;
	const showFiles = asBoolean(plugin.show_files) ?? DEFAULT_SETTINGS.showFiles;
	const shortModel = asBoolean(plugin.short_model) ?? DEFAULT_SETTINGS.shortModel;
	const appName =
		firstNonEmpty(asString(env.OMP_DISCORD_RPC_APP_NAME), asString(shared.app_name), asString(plugin.app_name)) ??
		DEFAULT_SETTINGS.appName;
	const pluginLargeImage = asString(plugin.large_image);
	const largeImage =
		shared.large_image !== undefined
			? shared.large_image
			: pluginLargeImage !== undefined
				? pluginLargeImage
				: DEFAULT_SETTINGS.largeImage;

	return {
		enabled,
		clientId,
		appName: appName.slice(0, 64) || DEFAULT_SETTINGS.appName,
		showProject,
		showModel,
		showTokens,
		showEffort,
		showButtons,
		showFiles,
		shortModel,
		largeImage,
	};
}

// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
// Minimum type surface of the omp extension host this plugin touches. Kept local and
// structural so the plugin loads without importing host type packages.

export interface OmpAgentInfo {
	kind?: string;
	id?: string;
	name?: string;
	depth?: number;
	parentId?: string;
}

export interface OmpUi {
	notify?(message: string, type?: "info" | "warning" | "error" | "success"): void;
}

export interface OmpSessionManager {
	getSessionId?(): string;
	getSessionFile?(): string | undefined;
	getEntries?(): unknown[];
}

export interface OmpContext {
	cwd?: string;
	model?: unknown;
	hasUI?: boolean;
	agent?: OmpAgentInfo;
	ui?: OmpUi;
	sessionManager?: OmpSessionManager;
	getContextUsage?(): unknown;
	getAsyncJobSnapshot?(): unknown;
	isIdle?(): boolean;
}

export type OmpEventHandler = (event: unknown, ctx: OmpContext) => unknown;

export interface OmpCommand {
	description: string;
	handler(args: string, ctx: OmpContext): unknown;
}

export interface OmpExtensionApi {
	on(event: string, handler: OmpEventHandler): void;
	registerCommand(name: string, command: OmpCommand): void;
	getThinkingLevel?(): unknown;
	logger?: {
		debug?(message: string, details?: unknown): void;
		warn?(message: string, details?: unknown): void;
	};
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

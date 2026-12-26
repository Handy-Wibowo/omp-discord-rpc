// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
// Turns omp tool calls into short human activity lines for Discord's `details` field.
// Never includes prompts or command lines: only generic verbs and, when explicitly
// enabled with `show_files`, a file's basename.

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

const FILE_KEYS = ["path", "file", "filePath", "file_path", "target_file", "target"] as const;

/** The final path segment, handling both `/` and `\`, or undefined. */
export function basenameOf(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim().replace(/[\\/]+$/g, "");
	if (!trimmed) return undefined;
	const parts = trimmed.split(/[\\/]/);
	const base = parts[parts.length - 1];
	return base && base.length > 0 ? base : undefined;
}

/** Best-effort file basename from a tool's args (direct keys or nested `input`). */
export function fileFromArgs(args: unknown): string | undefined {
	const record = asRecord(args);
	if (!record) return undefined;
	for (const key of FILE_KEYS) {
		const file = basenameOf(record[key]);
		if (file) return file;
	}
	const nested = asRecord(record.input);
	if (nested) {
		for (const key of FILE_KEYS) {
			const file = basenameOf(nested[key]);
			if (file) return file;
		}
	}
	return undefined;
}

/** Classifies a shell command into a generic activity without exposing the command line. */
export function classifyCommand(command: unknown): string {
	const text = typeof command === "string" ? command.toLowerCase() : "";
	if (!text) return "Running a command";
	if (/\b(vitest|jest|pytest|cargo test|go test|bun test|npm test|pnpm test|yarn test|node --test|mocha|rspec|phpunit)\b/.test(text)) {
		return "Running tests";
	}
	if (/\b(eslint|prettier|biome|tsc|typecheck|type-check|lint|ruff|mypy|clippy|shellcheck)\b/.test(text)) {
		return "Checking code";
	}
	if (/\b(npm|pnpm|yarn|bun)\s+(install|add|ci)\b|\b(pip3?|uv|poetry|pipenv)\s+(install|add|sync|lock)\b|\bcargo\s+(install|add)\b|\bgo\s+(get|mod)\b/.test(text)) {
		return "Installing dependencies";
	}
	if (/\b(vite build|webpack|rollup|cargo build|go build|dotnet build|gradle|mvn|cmake|make\b|tsc\b|xcodebuild)\b/.test(text)) {
		return "Building";
	}
	if (/\bgit\b/.test(text)) {
		return "Working with git";
	}
	return "Running a command";
}

/** Short activity text for an in-flight tool call in the main session. */
export function describeToolActivity(toolName: string, args: unknown, showFile = false): string {
	const name = String(toolName || "").toLowerCase();
	const file = showFile ? fileFromArgs(args) : undefined;
	switch (name) {
		case "edit":
		case "write":
		case "ast_edit":
			return file ? `Editing ${file}` : "Editing files";
		case "read":
			return file ? `Reading ${file}` : "Reading files";
		case "search":
		case "grep":
		case "glob":
		case "find":
		case "ast_grep":
		case "lsp":
			return "Searching the codebase";
		case "bash":
			return classifyCommand(asRecord(args)?.command);
		case "eval":
			return "Running code";
		case "debug":
			return "Debugging";
		case "browser":
			return "Browsing the web";
		case "web_search":
		case "read_url":
		case "fetch":
			return "Searching the web";
		case "task":
			return "Running subagents";
		case "ask":
			return "Waiting for your input";
		case "todo":
			return "Updating tasks";
		case "github":
			return "Working with GitHub";
		case "gitlab":
			return "Working with GitLab";
		case "generate_image":
			return "Generating an image";
		case "tts":
			return "Speaking";
		case "manage_skill":
			return "Managing skills";
		case "memory_edit":
		case "retain":
		case "recall":
		case "reflect":
		case "learn":
			return "Thinking";
		case "security_scan":
			return "Scanning for risks";
		case "computer":
			return "Using the computer";
		default:
			return name ? `Using ${toolName}` : "Thinking";
	}
}

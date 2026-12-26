// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
import { describe, expect, test } from "bun:test";
import { basenameOf, classifyCommand, describeToolActivity, fileFromArgs } from "../src/activity";

describe("tool activity text", () => {
	test("edits and reads hide file names unless showFile is on", () => {
		expect(describeToolActivity("edit", { path: "C:\\projects\\demo\\src\\tracker.ts" })).toBe("Editing files");
		expect(describeToolActivity("edit", { path: "C:\\projects\\demo\\src\\tracker.ts" }, true)).toBe("Editing tracker.ts");
		expect(describeToolActivity("write", { file_path: "/repo/README.md" }, true)).toBe("Editing README.md");
		expect(describeToolActivity("read", { filePath: "nested/dir/daemon.ts" }, true)).toBe("Reading daemon.ts");
	});

	test("commands become generic categories with no command line leaked", () => {
		expect(describeToolActivity("bash", { command: "bun test" })).toBe("Running tests");
		expect(describeToolActivity("bash", { command: "npx vitest run --reporter verbose" })).toBe("Running tests");
		expect(describeToolActivity("bash", { command: "git status --short" })).toBe("Working with git");
		expect(describeToolActivity("bash", { command: "npm install" })).toBe("Installing dependencies");
		expect(describeToolActivity("bash", { command: "cargo build --release" })).toBe("Building");
		expect(describeToolActivity("bash", { command: "tsc --noEmit" })).toBe("Checking code");
		expect(describeToolActivity("bash", { command: "echo secret-token-123" })).toBe("Running a command");
	});

	test("search, web and agent tools map to readable labels", () => {
		expect(describeToolActivity("grep", { pattern: "x" })).toBe("Searching the codebase");
		expect(describeToolActivity("web_search", { query: "x" })).toBe("Searching the web");
		expect(describeToolActivity("task", {})).toBe("Running subagents");
		expect(describeToolActivity("ask", {})).toBe("Waiting for your input");
		expect(describeToolActivity("github", {})).toBe("Working with GitHub");
		expect(describeToolActivity("mystery_tool", {})).toBe("Using mystery_tool");
	});

	test("file extraction only returns basenames", () => {
		expect(basenameOf("C:\\Users\\me\\project\\file.ts")).toBe("file.ts");
		expect(basenameOf("/a/b/c/")).toBe("c");
		expect(fileFromArgs({ input: { path: "/x/y/z.ts" } })).toBe("z.ts");
		expect(fileFromArgs({ command: "ls" })).toBeUndefined();
	});

	test("classifyCommand never includes the original command", () => {
		const secret = "curl https://example.com/?token=supersecret";
		expect(classifyCommand(secret)).toBe("Running a command");
		expect(classifyCommand(secret)).not.toContain("supersecret");
	});
});

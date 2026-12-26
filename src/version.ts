// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
// The small slice of the plugin package version the extension and daemon share.
import fs from "node:fs";
import { fileURLToPath } from "node:url";

function readVersion(): string {
	try {
		const file = fileURLToPath(new URL("../package.json", import.meta.url));
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (parsed && typeof parsed === "object" && "version" in parsed && typeof parsed.version === "string") {
			return parsed.version;
		}
	} catch {}
	return "0.0.0";
}

export const VERSION = readVersion();

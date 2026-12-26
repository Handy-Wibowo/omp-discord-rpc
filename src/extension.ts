// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
// omp extension entry: one Tracker per process, shared across every session and subagent binding.
import type { OmpExtensionApi } from "./omp-types";
import { Tracker } from "./tracker";

const TRACKER_KEY = Symbol.for("omp-discord-rpc.tracker");

export default function ompDiscordRpc(pi: OmpExtensionApi): void {
	const store = globalThis as unknown as Record<symbol, Tracker | undefined>;
	const tracker = (store[TRACKER_KEY] ??= new Tracker());
	tracker.attach(pi);
}

export { Tracker };

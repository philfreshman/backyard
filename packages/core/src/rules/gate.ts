import {
	acceptsWork,
	type CapacitySettings,
	type JobLoad,
} from "./capacity.ts";

/** What the app knows about itself and Docker. */
export interface AppStatus {
	/** The app is quitting (draining). */
	quitting: boolean;
	/** I paused Backyard as a whole. */
	paused: boolean;
	/** Docker answers. */
	dockerReachable: boolean;
}

export interface GateInput {
	app: AppStatus;
	/** I paused this repo. */
	repoPaused: boolean;
	/** The jobs the Mac holds, across all repos, from `jobLoad`. */
	load: JobLoad;
	capacity: CapacitySettings;
}

/** Why a gate is offline, in the order `gateState` checks them. */
export type GateOfflineReason =
	| "quitting"
	| "app-paused"
	| "docker-down"
	| "repo-paused"
	| "full";

export type GateDecision =
	| { online: true }
	| { online: false; reason: GateOfflineReason };

/**
 * Whether a repo's gate should be online: only while the app is neither
 * quitting nor paused, Docker answers, the repo is not paused and the capacity
 * rule accepts work. Otherwise it names the first reason that holds.
 */
export function gateState(input: GateInput): GateDecision {
	const reason = offlineReason(input);
	return reason === undefined ? { online: true } : { online: false, reason };
}

function offlineReason({
	app,
	repoPaused,
	load,
	capacity,
}: GateInput): GateOfflineReason | undefined {
	if (app.quitting) return "quitting";
	if (app.paused) return "app-paused";
	if (!app.dockerReachable) return "docker-down";
	if (repoPaused) return "repo-paused";
	if (!acceptsWork(load, capacity)) return "full";
	return undefined;
}

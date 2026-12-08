import { isAbsolute, join } from "node:path";

/**
 * The app's data folder (see "Storage" in docs/overview.md): `backyard` in
 * the Mac's folder for app data, `~/Library/Application Support`, unless
 * `BACKYARD_DATA_FOLDER` names another one. That must be an absolute path:
 * `bun run app:dev` runs in `apps/desktop`, so a relative one would put the
 * tokens and the gates' credentials inside the repo.
 */
export function dataFolder(
	env: { BACKYARD_DATA_FOLDER?: string },
	appData: string,
): string {
	const chosen = env.BACKYARD_DATA_FOLDER;
	if (!chosen) return join(appData, "backyard");
	if (!isAbsolute(chosen)) {
		throw new Error(
			`BACKYARD_DATA_FOLDER must be an absolute path, not ${chosen}`,
		);
	}
	return chosen;
}

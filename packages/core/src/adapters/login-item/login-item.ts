/**
 * Whether macOS opens Backyard when I log in. macOS keeps it as the app's
 * login item, not settings.json, so a change in System Settings counts too.
 */
export interface LoginItem {
	isOn(): boolean;
	turn(on: boolean): void;
}

/**
 * A login item that lives only as long as the app: for tests, and for runs
 * from source, which must not add Electron itself to my login items.
 */
export function memoryLoginItem(): LoginItem {
	let on = false;
	return {
		isOn: () => on,
		turn: (next) => {
			on = next;
		},
	};
}

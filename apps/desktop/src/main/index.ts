// The Electron main process: hosts Backyard's core and its window (see
// "Backyard app" in docs/app.md). The logic is in `host.ts`, `window.ts`,
// `window-security.ts` and `ipc.ts`, where tests can reach it; this file
// only hands them Electron's parts.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	answerMessage,
	Core,
	dataFolder,
	openAdapters,
	serveControlSocket,
	socketPath,
} from "@backyard/core";
import {
	app,
	BrowserWindow,
	ipcMain,
	Menu,
	nativeTheme,
	powerSaveBlocker,
	safeStorage,
	shell,
} from "electron";
import { runHost } from "./host.ts";
import { forwardEvents, serveCalls } from "./ipc.ts";
import { powerSaveKeepAwake } from "./keep-awake.ts";
import { chooseLoginItem } from "./login-item.ts";
import { guardWindow, windowPreferences } from "./window-security.ts";
import { keepWindow } from "./window.ts";

const data = chooseDataFolder();

/**
 * Backyard's page: the dev server's while `bun run app:dev` runs, else the
 * file the build made.
 */
const page =
	!app.isPackaged && process.env.ELECTRON_RENDERER_URL
		? process.env.ELECTRON_RENDERER_URL
		: pathToFileURL(join(import.meta.dirname, "../renderer/index.html")).href;

app.setName("Backyard");
// Electron's own files, its single-instance lock among them, go into a folder
// of their own in the data folder, so one data folder has one running app.
app.setPath("userData", join(data, "electron"));
// The title bar and the scroll bars match the window's dark look.
nativeTheme.themeSource = "dark";

void runHost({
	app,
	openCore: () =>
		new Core(
			openAdapters({
				dataFolder: data,
				encryption: safeStorage,
				loginItem: chooseLoginItem(app),
				keepAwake: powerSaveKeepAwake(powerSaveBlocker),
				// `backyard quit` comes this way, and stops core like the menu.
				quitApp: () => app.quit(),
			}),
		),
	serveControl: (core) => serveControlSocket({ path: socketPath(data), core }),
	showMenu: () =>
		Menu.setApplicationMenu(
			Menu.buildFromTemplate([
				{ role: "appMenu" },
				{ role: "editMenu" },
				{ role: "viewMenu" },
				{ role: "windowMenu" },
			]),
		),
	showWindow: (core) => {
		serveCalls(ipcMain, {
			page,
			answer: (input) => answerMessage(core, input),
		});
		keepWindow(app, () => openWindow(core));
	},
	signals: process,
	log: (line) => console.log(line),
});

/** Opens the main window on Backyard's page, with core's events going to it. */
function openWindow(core: Core): BrowserWindow {
	const window = new BrowserWindow({
		title: "backyard",
		width: 1280,
		height: 880,
		minWidth: 900,
		minHeight: 560,
		// The page's background, so no white shows before it has loaded.
		backgroundColor: "#0f1110",
		show: false,
		webPreferences: windowPreferences(
			join(import.meta.dirname, "../preload/index.cjs"),
		),
	});
	guardWindow(window.webContents, (url) => void shell.openExternal(url));
	forwardEvents(core, window.webContents);
	window.once("ready-to-show", () => window.show());
	void window.loadURL(page);
	return window;
}

/** The data folder, or the reason it cannot be used and an exit. */
function chooseDataFolder(): string {
	try {
		return dataFolder(process.env, app.getPath("appData"));
	} catch (error) {
		console.error((error as Error).message);
		return process.exit(1);
	}
}

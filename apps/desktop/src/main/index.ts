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
	type NativeImage,
	nativeImage,
	nativeTheme,
	powerSaveBlocker,
	safeStorage,
	shell,
	Tray,
} from "electron";
import { runHost } from "./host.ts";
import { forwardEvents, openScreen, serveCalls } from "./ipc.ts";
import { powerSaveKeepAwake } from "./keep-awake.ts";
import {
	keepMenuBar,
	type MenuBar,
	type MenuBarTray,
} from "./keep-menu-bar.ts";
import { chooseLoginItem } from "./login-item.ts";
import { drawIcon } from "./menu-bar-icon.ts";
import type { MenuBarIcon } from "./menu-bar.ts";
import { guardWindow, windowPreferences } from "./window-security.ts";
import { type AppWindow, keepWindow } from "./window.ts";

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
// The side panel's see-through material, the window's buttons and the scroll
// bars match the window's dark look.
nativeTheme.themeSource = "dark";
// A run from source is Electron itself, with Electron's icon in the Dock;
// the built app has Backyard's from its bundle.
if (!app.isPackaged) {
	const icon = join(import.meta.dirname, "../../build/icon.png");
	void app.whenReady().then(() => app.dock?.setIcon(icon));
}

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
		const show = keepWindow(app, (path) => openWindow(core, path));
		const menuBar: MenuBar = keepMenuBar({
			core,
			createTray: openTray,
			open: (path) => {
				// The app is in the background when its menu bar icon is clicked.
				app.focus({ steal: true });
				show(path);
			},
			quit: () => app.quit(),
			log: (line) => console.log(line),
		});
		serveCalls(ipcMain, {
			page,
			answer: async (input) => {
				const answer = await answerMessage(core, input);
				// A change from the window, such as turning the icon on, shows at
				// once. Reads, such as the job log every second, change nothing.
				if (!isRead(input)) menuBar.refresh();
				return answer;
			},
		});
		// Once Backyard quits, the icon goes: its menu could open no window.
		app.on("before-quit", () => menuBar.stop());
	},
	signals: process,
	log: (line) => console.log(line),
});

/**
 * Opens the main window on Backyard's page, at the screen of `path` when
 * given, with core's events going to it.
 */
function openWindow(core: Core, path?: string): AppWindow {
	const window = new BrowserWindow({
		title: "backyard",
		width: 1280,
		height: 880,
		minWidth: 900,
		minHeight: 560,
		// No title bar: the page reaches the window's top, and the sidebar holds
		// the window's buttons, centred in its top row
		// (`--top-bar-height` in base.css).
		titleBarStyle: "hidden",
		trafficLightPosition: { x: 18, y: 15 },
		// macOS blurs what is behind the window into its background. The page
		// covers it everywhere but in the sidebar, which lets a little through.
		vibrancy: "sidebar",
		backgroundColor: "#00000000",
		show: false,
		webPreferences: windowPreferences(
			join(import.meta.dirname, "../preload/index.cjs"),
		),
	});
	guardWindow(window.webContents, (url) => void shell.openExternal(url));
	forwardEvents(core, window.webContents);
	window.once("ready-to-show", () => window.show());
	// The window's screens live in the hash (see "Window stack" in docs/app.md).
	void window.loadURL(path === undefined ? page : `${page}#${path}`);
	return {
		show: () => window.show(),
		open: (screen) => openScreen(window.webContents, screen),
		once: (event, listener) => window.once(event, listener),
	};
}

/** The window's calls that only read core. */
const READS = new Set(["status", "list-jobs", "job-log", "list-history"]);

function isRead(input: unknown): boolean {
	const type = (input as { type?: unknown } | null)?.type;
	return typeof type === "string" && READS.has(type);
}

/** The menu bar icon's images, each drawn once. */
const trayImages = new Map<MenuBarIcon, NativeImage>();

function trayImage(icon: MenuBarIcon): NativeImage {
	let image = trayImages.get(icon);
	if (!image) {
		const { pixels, ...size } = drawIcon(icon);
		image = nativeImage.createFromBitmap(Buffer.from(pixels), size);
		image.setTemplateImage(true);
		trayImages.set(icon, image);
	}
	return image;
}

/** Puts Backyard's icon in the menu bar. */
function openTray(icon: MenuBarIcon): MenuBarTray {
	const tray = new Tray(trayImage(icon));
	return {
		setIcon: (next) => tray.setImage(trayImage(next)),
		// Digits of one width, so the title does not jump as the counts change.
		setTitle: (title) => tray.setTitle(title, { fontType: "monospacedDigit" }),
		setToolTip: (toolTip) => tray.setToolTip(toolTip),
		setMenu: (items, events) => {
			const menu = Menu.buildFromTemplate(items);
			menu.on("menu-will-show", () => events.opened());
			menu.on("menu-will-close", () => events.closed());
			tray.setContextMenu(menu);
		},
		destroy: () => tray.destroy(),
	};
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

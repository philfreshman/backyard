// The Electron main process: hosts Backyard's core, without a window for now
// (see "Backyard app" in docs/overview.md). The logic is in `host.ts`, where
// tests can reach it; this file only hands it Electron's parts.
import { join } from "node:path";
import {
	Core,
	openAdapters,
	serveControlSocket,
	socketPath,
} from "@backyard/core";
import { app, Menu, safeStorage } from "electron";
import { dataFolder } from "./data-folder.ts";
import { runHost } from "./host.ts";

const data = chooseDataFolder();

app.setName("Backyard");
// Electron's own files, its single-instance lock among them, go into a folder
// of their own in the data folder, so one data folder has one running app.
app.setPath("userData", join(data, "electron"));

void runHost({
	app,
	openCore: () =>
		new Core(openAdapters({ dataFolder: data, encryption: safeStorage })),
	serveControl: (core) => serveControlSocket({ path: socketPath(data), core }),
	// The app menu holds "Quit"; with no window, there is nothing else yet.
	showMenu: () =>
		Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: "appMenu" }])),
	signals: process,
	log: (line) => console.log(line),
});

/** The data folder, or the reason it cannot be used and an exit. */
function chooseDataFolder(): string {
	try {
		return dataFolder(process.env, app.getPath("appData"));
	} catch (error) {
		console.error((error as Error).message);
		return process.exit(1);
	}
}

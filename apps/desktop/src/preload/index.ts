// The window's preload: hands the page its API to core, and nothing of Node
// or Electron (see "Window stack" in docs/app.md).
import { contextBridge, ipcRenderer } from "electron";
import { createBackyardApi } from "./api.ts";

contextBridge.exposeInMainWorld("backyard", createBackyardApi(ipcRenderer));

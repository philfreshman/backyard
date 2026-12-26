import { tauriApi } from "./api";
import { mountApp } from "./app/app";
import "./styles/index.css";

const root = document.querySelector<HTMLElement>("#app");
if (root) {
    mountApp(root, tauriApi).catch((error: unknown) => {
        root.textContent = `Backyard could not start: ${String(error)}`;
    });
}

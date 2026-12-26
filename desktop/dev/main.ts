import { mountApp } from "../src/app/app";
import { madeUpApi } from "./api";
import { guideViewFrom } from "./guide-choice";
import "../src/styles/index.css";

const root = document.querySelector<HTMLElement>("#app");
if (root) {
    openWindow(root).catch((error: unknown) => {
        root.textContent = `This page could not start: ${String(error)}`;
    });
}

async function openWindow(place: HTMLElement): Promise<void> {
    await mountApp(place, madeUpApi(guideViewFrom(window.location.search)));
}

import { statusLabel } from "./status";

const status = document.querySelector<HTMLSpanElement>("#status");
if (status) status.textContent = statusLabel(false);

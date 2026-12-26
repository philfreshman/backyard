import type { ConnectionStatus } from "../api";

/** Human-readable connection status of this device, shown in the dashboard and tray. */
export function statusLabel(status: ConnectionStatus): string {
    return status === "online" ? "Online" : "Offline";
}

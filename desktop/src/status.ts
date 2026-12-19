/** Human-readable connection status of this device, shown in the dashboard and tray. */
export function statusLabel(online: boolean): string {
  return online ? "Online" : "Offline";
}

import { decodeBase64Url, randomToken } from "../encoding";
import { deviceIdFor, verifyDeviceSignature } from "./device-key";
import type { Link, LinkStore } from "./store";

const NONCE_TTL_MS = 10 * 60_000;
const UNLINK_MAX_SKEW_MS = 5 * 60_000;

/** A refused linking step, with the HTTP status to answer with. */
export class LinkError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface LinkDependencies {
  store: LinkStore;
  /** Exchanges the OAuth code and returns the installer's user ID if they can access the installation. */
  resolveInstaller: (code: string, installationId: number) => Promise<number>;
  now: () => number;
}

/** What the device signs to confirm a link. */
export const linkMessage = (nonce: string) => `backyard-ci:link:${nonce}`;

/** What the device signs to remove a link. */
export const unlinkMessage = (installationId: number, timestamp: number) =>
  `backyard-ci:unlink:${installationId}:${timestamp}`;

/** Step 1, after GitHub's install redirect: remember who installed what under a one-time nonce. */
export async function startLink(
  { installationId, code }: { installationId: number; code: string },
  { store, resolveInstaller, now }: LinkDependencies,
): Promise<{ nonce: string }> {
  const ownerId = await resolveInstaller(code, installationId);
  const nonce = randomToken();
  await store.putPendingLink(nonce, { installationId, ownerId, expiresAt: now() + NONCE_TTL_MS });
  return { nonce };
}

/** Step 2, from the desktop app: bind the pending installation to the device that signed the nonce. */
export async function confirmLink(
  { nonce, publicKey, signature }: { nonce: string; publicKey: string; signature: string },
  { store, now }: LinkDependencies,
): Promise<Link> {
  // Taken before the signature check, so every nonce is spent by its first use.
  const pending = await store.takePendingLink(nonce);
  if (!pending || pending.expiresAt <= now()) {
    throw new LinkError(410, "link request expired or already used");
  }

  const key = await verifiedKey(publicKey, linkMessage(nonce), signature);
  const deviceId = await deviceIdFor(key);
  const link = { installationId: pending.installationId, deviceId, ownerId: pending.ownerId };

  await store.putDevice(deviceId, { publicKey: key });
  await store.putLink(link);
  return link;
}

/** Removes a link. Only the device it points to may do so. */
export async function unlink(
  request: { installationId: number; publicKey: string; timestamp: number; signature: string },
  { store, now }: LinkDependencies,
): Promise<void> {
  if (Math.abs(now() - request.timestamp) > UNLINK_MAX_SKEW_MS) {
    throw new LinkError(401, "stale unlink request");
  }
  const message = unlinkMessage(request.installationId, request.timestamp);
  const key = await verifiedKey(request.publicKey, message, request.signature);

  const link = await store.getLink(request.installationId);
  if (!link) return;
  if (link.deviceId !== (await deviceIdFor(key))) {
    throw new LinkError(403, "installation is linked to another device");
  }
  await store.deleteLink(request.installationId);
}

async function verifiedKey(publicKey: string, message: string, signature: string) {
  const key = decodeBase64Url(publicKey);
  if (!key || !(await verifyDeviceSignature(key, message, signature))) {
    throw new LinkError(401, "invalid device signature");
  }
  return key;
}

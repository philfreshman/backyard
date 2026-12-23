import type { RunApproval, RunRefusal } from "../devices/protocol";
import type { WorkflowRun } from "../github/app-client";
import { type ActionsTokenClaims, InvalidTokenError } from "../github/oidc";
import type { Link } from "../links/store";
import { decide, FALLBACK_RUNNER, type RefusalReason } from "./decide";

/** A container image reference: no whitespace or shell metacharacters, at most 255 characters. */
const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._\-/:@]{0,254}$/;

export interface PickDependencies {
  verifyToken: (token: string) => Promise<ActionsTokenClaims>;
  fetchRun: (
    repository: string,
    runId: number,
  ) => Promise<{ installationId: number; run: WorkflowRun }>;
  getLink: (installationId: number) => Promise<Link | undefined>;
  device: (deviceId: string) => {
    isOnline(): Promise<boolean>;
    /** Returns false if the device takes no new runs. */
    approveRun(approval: RunApproval): Promise<boolean>;
    runRefused(refusal: RunRefusal): Promise<void>;
  };
}

class InvalidRequestError extends Error {}

/**
 * `POST /pick`, called by the pick-runner action with its OIDC token.
 * Always answers 200 with a runner; any problem means `ubuntu-latest`.
 */
export async function handlePick(request: Request, deps: PickDependencies): Promise<Response> {
  try {
    return Response.json(await pick(request, deps));
  } catch (error) {
    const reason =
      error instanceof InvalidTokenError
        ? "invalid_token"
        : error instanceof InvalidRequestError
          ? "invalid_request"
          : "error";
    if (reason === "error") console.error("pick failed", error);
    return Response.json({ runner: FALLBACK_RUNNER, reason });
  }
}

async function pick(request: Request, deps: PickDependencies) {
  const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/)?.[1];
  if (!token) return { runner: FALLBACK_RUNNER, reason: "missing_token" };
  const image = await imageInput(request);

  const claims = await deps.verifyToken(token);
  const { installationId, run } = await deps.fetchRun(claims.repository, claims.runId);
  const link = await deps.getLink(installationId);
  const device = link && deps.device(link.deviceId);
  const decision = decide({
    token: claims,
    run,
    ownerId: link?.ownerId,
    deviceOnline: (await device?.isOnline()) ?? false,
  });
  const refuse = async (reason: RefusalReason) => {
    if (device && belongsToDevice(reason)) {
      await tellDevice(device, { runId: run.id, repository: claims.repository, reason });
    }
    return { runner: FALLBACK_RUNNER, reason };
  };
  if (!decision.approved) return refuse(decision.reason);

  const accepted = await device?.approveRun({
    runId: run.id,
    repository: claims.repository,
    triggeringActor: run.triggeringActor,
    ...(image ? { image } : {}),
  });
  return accepted ? { runner: decision.runner } : refuse("device_paused");
}

/** A mismatched run may be from a repository that isn't the device's. */
const belongsToDevice = (reason: RefusalReason) =>
  reason !== "not_linked" && reason !== "run_mismatch";

/** Only informs the user, so a failure must not change where the run goes. */
async function tellDevice(
  device: ReturnType<PickDependencies["device"]>,
  refusal: RunRefusal,
): Promise<void> {
  try {
    await device.runRefused(refusal);
  } catch (error) {
    console.error(`telling the device about run ${refusal.runId} failed`, error);
  }
}

async function imageInput(request: Request): Promise<string | undefined> {
  const text = await request.text();
  if (text.trim() === "") return undefined;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new InvalidRequestError("body is not JSON");
  }
  if (typeof body !== "object" || body === null)
    throw new InvalidRequestError("expected an object");
  const { image } = body as { image?: unknown };
  if (image === undefined || image === "") return undefined;
  if (typeof image !== "string" || !IMAGE.test(image))
    throw new InvalidRequestError("invalid image");
  return image;
}

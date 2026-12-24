import type { RunApproval, RunRefusal } from "../devices/protocol";
import type { WorkflowRun } from "../github/app-client";
import { type ActionsTokenClaims, InvalidTokenError } from "../github/oidc";
import type { Move } from "../jobs/recovery";
import type { Link } from "../links/store";
import { decide, FALLBACK_RUNNER } from "./decide";
import { isSomeoneElses, type PickReason } from "./reasons";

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
    /** Why the worker moved a run to GitHub, if it did. */
    moveOf: (runId: number) => Promise<Move | undefined>;
    /** Lets work go on after the answer was sent. */
    inBackground: (work: Promise<void>) => void;
}

interface PickAnswer {
    runner: string;
    reason?: PickReason;
}

/**
 * `POST /pick`, called by the pick-runner action with its OIDC token.
 * Always answers 200 with a runner; any problem means `ubuntu-latest`.
 */
export async function handlePick(request: Request, deps: PickDependencies): Promise<Response> {
    try {
        return Response.json(await pick(request, deps));
    } catch (error) {
        if (error instanceof InvalidTokenError) return Response.json(onGitHub("invalid_token"));
        console.error("pick failed", error);
        return Response.json(onGitHub("error"));
    }
}

const onGitHub = (reason: PickReason): PickAnswer => ({ runner: FALLBACK_RUNNER, reason });

async function pick(request: Request, deps: PickDependencies): Promise<PickAnswer> {
    const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/)?.[1];
    if (!token) return onGitHub("missing_token");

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
    const refuse = (reason: PickReason) => {
        if (device && belongsToDevice(reason)) {
            const tell = async () =>
                device.runRefused(
                    refusalOf(run, claims.repository, await realReason(run, reason, deps)),
                );
            deps.inBackground(tellDevice(run.id, tell));
        }
        return onGitHub(reason);
    };
    if (!decision.approved) return refuse(decision.reason);

    const input = await readInput(request);
    if (!input) return refuse("invalid_request");
    const accepted = await device?.approveRun({
        runId: run.id,
        repository: claims.repository,
        triggeringActor: run.triggeringActor,
        ...input,
    });
    return accepted ? { runner: decision.runner } : refuse("device_paused");
}

type RealReason = Pick<RunRefusal, "reason" | "movedFrom">;

const refusalOf = (
    { id, attempt, workflowFile }: WorkflowRun,
    repository: string,
    why: RealReason,
): RunRefusal => ({
    runId: id,
    runAttempt: attempt,
    repository,
    ...(workflowFile && isFromOwner(why.reason) ? { workflowFile } : {}),
    ...why,
});

/** Whoever opened a pull request from a fork may have named the workflow's file. */
const isFromOwner = (reason: RunRefusal["reason"]) =>
    !isSomeoneElses(reason) && reason !== "fork_pull_request";

/** Looks behind a re-run by the App, which only moves a run to GitHub. */
async function realReason(
    { id, attempt }: WorkflowRun,
    reason: PickReason,
    { moveOf }: PickDependencies,
): Promise<RealReason> {
    if (reason !== "triggering_actor_not_owner") return { reason };
    const move = await moveOf(id);
    return move && attempt === move.fromAttempt + 1
        ? { reason: move.reason, movedFrom: move.fromAttempt }
        : { reason };
}

/** A mismatched run may be from a repository that isn't the device's. */
const belongsToDevice = (reason: PickReason) =>
    reason !== "not_linked" && reason !== "run_mismatch";

/** Only informs the user, so a failure must not change where the run goes, and nobody waits for it. */
async function tellDevice(runId: number, tell: () => Promise<void>): Promise<void> {
    try {
        await tell();
    } catch (error) {
        console.error(`telling the device about run ${runId} failed`, error);
    }
}

/** What the workflow asks for, or nothing if it can't be used. */
async function readInput(request: Request): Promise<{ image?: string } | undefined> {
    const text = await request.text();
    if (text.trim() === "") return {};
    let body: unknown;
    try {
        body = JSON.parse(text);
    } catch {
        return undefined;
    }
    if (typeof body !== "object" || body === null) return undefined;
    const { image } = body as { image?: unknown };
    if (image === undefined || image === "") return {};
    return typeof image === "string" && IMAGE.test(image) ? { image } : undefined;
}

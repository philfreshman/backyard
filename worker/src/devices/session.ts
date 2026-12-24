import { DurableObject } from "cloudflare:workers";
import { loadConfig } from "../config";
import { randomToken } from "../encoding";
import { GitHubAppClient } from "../github/app-client";
import type { Env } from "../index";
import { ActiveJobs, type RunToMove, runToMove, type TrackedJob } from "../jobs/active-jobs";
import { verifyDeviceSignature } from "../links/device-key";
import { isSomeoneElses } from "../pick/reasons";
import { RunApprovals } from "./approvals";
import { type EntryLimits, ExpiringEntries } from "./expiring-entries";
import {
    AUTH_TIMEOUT_MS,
    CloseCode,
    connectMessage,
    FEATURES,
    type JobFinishedMessage,
    type JobMessage,
    type JobResult,
    type JobStatusMessage,
    type KeptMessage,
    OFFLINE_AFTER_MS,
    parseDeviceMessage,
    PAUSE_LEASE_MS,
    type PauseMessage,
    type RunApproval,
    type RunRefusal,
    type WorkerMessage,
} from "./protocol";

/** How long news waits for a device that is offline. */
export const DELIVERY_TTL_MS = 7 * 24 * 60 * 60_000;
export const MAX_DELIVERIES = 100;
const DELIVERY_LIMITS: EntryLimits = { ttlMs: DELIVERY_TTL_MS, max: MAX_DELIVERIES };
/** Fewer, because a busy repository has many of them and they matter least to the user. */
export const MAX_SOMEONE_ELSES_REFUSALS = 50;

/** Per-socket state, kept as the WebSocket attachment so it survives hibernation. */
interface Connection {
    deviceId: string;
    nonce: string;
    authenticated: boolean;
    /** Last time the device was heard from, or when it connected. */
    lastSeen: number;
    /**
     * The device takes no new runs until then, unless it renews the pause. Kept with the socket, so
     * that a pause can't outlive the connection of an app that crashed or restarted.
     */
    pausedUntil?: number;
    /** The `pause` that is being answered. `resume` and a newer `pause` replace it. */
    pauseId?: number;
}

/**
 * One instance per device (named by device ID). Holds the device's WebSocket, authenticates it
 * with a signed challenge, tracks its heartbeat, pushes job messages to it and remembers the
 * runs `pick` approved for it.
 */
export class DeviceSession extends DurableObject<Env> {
    private readonly approvals = new RunApprovals(this.ctx.storage);
    private readonly jobs = new ActiveJobs(this.ctx.storage);
    /** Jobs the device was given and whose result GitHub hasn't sent yet, even if it is done. */
    private readonly awaitedResults = new ExpiringEntries<true>(
        this.ctx.storage,
        "awaited-result:",
        DELIVERY_LIMITS,
    );
    /** News the device hasn't confirmed yet. Each kind has its own limit, so none pushes out another. */
    private readonly results = this.newsStore("delivery:", MAX_DELIVERIES);
    private readonly refusals = this.newsStore("refusal:", MAX_DELIVERIES);
    private readonly someoneElsesRefusals = this.newsStore(
        "other-refusal:",
        MAX_SOMEONE_ELSES_REFUSALS,
    );
    /** In the order they are sent. The setup guide shows the last run it hears of, so the owner's. */
    private readonly news = [this.results, this.someoneElsesRefusals, this.refusals];

    override async fetch(request: Request): Promise<Response> {
        const deviceId = new URL(request.url).searchParams.get("device") ?? "";
        const registry = this.env.LINKS.get(this.env.LINKS.idFromName("registry"));
        if (!(await registry.getDevice(deviceId))) {
            return new Response("unknown device", { status: 404 });
        }

        const { 0: client, 1: server } = new WebSocketPair();
        this.ctx.acceptWebSocket(server);
        const connection: Connection = {
            deviceId,
            nonce: randomToken(),
            authenticated: false,
            lastSeen: Date.now(),
        };
        server.serializeAttachment(connection);
        send(server, { type: "challenge", nonce: connection.nonce });
        await this.scheduleCheck();
        return new Response(null, { status: 101, webSocket: client });
    }

    override async webSocketMessage(socket: WebSocket, frame: string | ArrayBuffer): Promise<void> {
        const connection = attachment(socket);
        const message = parseDeviceMessage(frame);
        if (!message) {
            socket.close(CloseCode.UnsupportedData, "unsupported message");
            return;
        }

        if (!connection.authenticated) {
            if (message.type !== "auth" || !(await this.verify(connection, message.signature))) {
                socket.close(CloseCode.AuthenticationFailed, "authentication failed");
                return;
            }
            this.closeOthers(socket);
            socket.serializeAttachment({
                ...connection,
                authenticated: true,
                lastSeen: Date.now(),
            });
            send(socket, { type: "ready", features: FEATURES });
            await this.checkJobs();
            await this.scheduleCheck();
            // Last, because it fails if the socket closed meanwhile.
            await this.sendDeliveries(socket);
            return;
        }

        socket.serializeAttachment({ ...connection, lastSeen: Date.now() });
        if (message.type === "ping") send(socket, { type: "pong" });
        if (message.type === "job_finished") await this.jobFinished(message);
        if (message.type === "received") await this.forgetDelivery(message.delivery);
        if (message.type === "pause") await this.pause(socket, message);
        if (message.type === "resume") setPause(socket, {});
    }

    /** Completes the closing handshake the device started. */
    override async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
        // Codes like 1005 ("no code given") and 1006 (abnormal) may be received but never sent.
        socket.close(canSend(code) ? code : CloseCode.Normal, reason);
        await this.checkJobs();
        await this.scheduleCheck();
    }

    /** Closes sockets that missed their deadline and schedules the next check. */
    override async alarm(): Promise<void> {
        const now = Date.now();
        for (const socket of this.ctx.getWebSockets()) {
            if (deadline(attachment(socket)) <= now) socket.close(CloseCode.Timeout, "timed out");
        }
        await this.checkJobs();
        await this.scheduleCheck();
    }

    /** Whether an authenticated device is connected and its heartbeat isn't overdue. */
    async isOnline(): Promise<boolean> {
        return this.onlineSocket() !== undefined;
    }

    /**
     * Records a run `pick` approved and tells the device to prepare it (pre-pull the image).
     * Returns false if the device takes no new runs: then nothing is recorded.
     */
    async approveRun(approval: RunApproval): Promise<boolean> {
        if (this.isPaused()) return false;
        await this.approvals.add(approval);
        this.sendToDevice({ type: "prepare", ...approval });
        await this.scheduleCheck();
        return true;
    }

    /** Tells the device why a run went to GitHub, and keeps that until the device confirms it. */
    async runRefused(refusal: RunRefusal): Promise<void> {
        const message = { type: "run_refused", ...refusal, refusedAt: Date.now() } as const;
        // With the attempt, so that confirming one can't delete the news about a later one.
        const delivery = `run:${refusal.runId}:${refusal.runAttempt}`;
        const store = isSomeoneElses(refusal.reason) ? this.someoneElsesRefusals : this.refusals;
        await store.put(delivery, message);
        await this.scheduleCheck();
        this.sendToDevice({ ...message, delivery });
    }

    /** The approval for a run, if `pick` approved it for this device and it hasn't expired. */
    async approvedRun(runId: number): Promise<RunApproval | undefined> {
        return this.approvals.get(runId);
    }

    /** Sends a job to the device. Returns false if the device is offline. */
    async pushJob(job: JobMessage): Promise<boolean> {
        return this.sendToDevice({ type: "job", ...job });
    }

    /** Remembers a job the device was given, so it can be re-run on GitHub if the device fails. */
    async trackJob(job: TrackedJob): Promise<void> {
        await this.jobs.track(job);
        await this.awaitedResults.put(String(job.jobId), true);
        await this.approvals.reopen(job.runId);
        await this.scheduleCheck();
    }

    /** Stops tracking a job the device never received. */
    async untrackJob(jobId: number): Promise<void> {
        await this.jobs.forget(jobId);
        await this.awaitedResults.delete(String(jobId));
        await this.scheduleCheck();
    }

    /**
     * Records a job's progress and forwards it to the device. Returns false if it is offline: then
     * it gets the result of a job once it is back.
     */
    async jobStatusChanged(status: JobStatusMessage): Promise<boolean> {
        await this.jobs.update(status);
        const delivery = await this.keepResult(status);
        await this.scheduleCheck();
        return this.sendToDevice({
            type: "job_status",
            ...status,
            ...(delivery ? { delivery } : {}),
        });
    }

    /**
     * Keeps how a job of this device ended until the device confirms it. Also while it is online,
     * because a connection can be dead for a minute before anyone notices. Returns the delivery's ID.
     */
    private async keepResult(status: JobStatusMessage): Promise<string | undefined> {
        if (status.action !== "completed") return undefined;
        if (!(await this.awaitedResults.delete(String(status.jobId)))) return undefined;
        const delivery = `job:${status.jobId}`;
        await this.results.put(delivery, { type: "job_status", ...resultOf(status) });
        return delivery;
    }

    private newsStore(prefix: string, max: number): ExpiringEntries<KeptMessage> {
        return new ExpiringEntries(this.ctx.storage, prefix, { ttlMs: DELIVERY_TTL_MS, max });
    }

    private async sendDeliveries(socket: WebSocket): Promise<void> {
        for (const store of this.news) {
            for (const [delivery, message] of await store.list())
                send(socket, { ...message, delivery });
        }
    }

    private async forgetDelivery(delivery: string): Promise<void> {
        for (const store of this.news) await store.delete(delivery);
        await this.scheduleCheck();
    }

    /** Stops new runs for the device, and tells it how many approved ones may still send jobs. */
    private async pause(socket: WebSocket, { id, onlyIfIdle }: PauseMessage): Promise<void> {
        setPause(socket, {
            pauseId: id,
            pausedUntil: onlyIfIdle ? undefined : Date.now() + PAUSE_LEASE_MS,
        });
        const app = new GitHubAppClient(loadConfig(this.env).github);
        const openRuns = await this.approvals.countOpen((repository, runId) =>
            app.isRunOver(repository, runId),
        );
        // Nothing may be awaited from here on: a run approved in between would be overlooked.
        if (this.onlineSocket() !== socket || attachment(socket).pauseId !== id) return;
        if (onlyIfIdle && openRuns === 0) {
            setPause(socket, { pauseId: id, pausedUntil: Date.now() + PAUSE_LEASE_MS });
        }
        send(socket, { type: "pause_state", id, paused: this.isPaused(), openRuns });
    }

    private isPaused(): boolean {
        const socket = this.onlineSocket();
        return socket !== undefined && (attachment(socket).pausedUntil ?? 0) > Date.now();
    }

    /**
     * The device is done with a job. GitHub reports the result itself; a job the device couldn't
     * start is still queued there, so its run is re-run on GitHub now instead of after the
     * start timeout.
     */
    private async jobFinished({ jobId, outcome }: JobFinishedMessage): Promise<void> {
        const job = await this.jobs.take(jobId);
        if (job && outcome === "not_started") {
            await this.moveToGitHub(runToMove(job, "job_not_started"));
        }
        await this.scheduleCheck();
    }

    /** Hands runs the device can't finish (offline too long, job never started) to RunRecovery. */
    private async checkJobs(): Promise<void> {
        const runs = await this.jobs.due(this.onlineSocket() !== undefined);
        for (const run of runs) await this.moveToGitHub(run);
    }

    private async moveToGitHub(run: RunToMove): Promise<void> {
        const recovery = this.env.RUNS.get(this.env.RUNS.idFromName(String(run.runId)));
        await recovery.start({ ...run, rerun: true });
    }

    private sendToDevice(message: WorkerMessage): boolean {
        const socket = this.onlineSocket();
        if (!socket) return false;
        send(socket, message);
        return true;
    }

    private onlineSocket(): WebSocket | undefined {
        const now = Date.now();
        return this.ctx.getWebSockets().find((socket) => {
            const connection = attachment(socket);
            return connection.authenticated && deadline(connection) > now;
        });
    }

    private async verify(connection: Connection, signature: string): Promise<boolean> {
        const registry = this.env.LINKS.get(this.env.LINKS.idFromName("registry"));
        const device = await registry.getDevice(connection.deviceId);
        if (!device) return false;
        const message = connectMessage(connection.deviceId, connection.nonce);
        return verifyDeviceSignature(device.publicKey, message, signature);
    }

    /** A device has one live connection: a newly authenticated one replaces the rest. */
    private closeOthers(current: WebSocket): void {
        for (const socket of this.ctx.getWebSockets()) {
            if (socket !== current)
                socket.close(CloseCode.Replaced, "replaced by a new connection");
        }
    }

    /** Schedules the alarm for the next socket deadline, job check or expiry of what is stored. */
    private async scheduleCheck(): Promise<void> {
        const nextApprovalExpiry = await this.approvals.sweep();
        const nextResultExpiry = await this.awaitedResults.sweep();
        const nextNewsExpiries = await Promise.all(this.news.map((store) => store.sweep()));
        const nextJobCheck = await this.jobs.nextCheck();
        const deadlines = this.ctx.getWebSockets().map((socket) => deadline(attachment(socket)));
        for (const at of [
            nextApprovalExpiry,
            nextResultExpiry,
            ...nextNewsExpiries,
            nextJobCheck,
        ]) {
            if (at !== undefined) deadlines.push(at);
        }
        if (deadlines.length === 0) await this.ctx.storage.deleteAlarm();
        else await this.ctx.storage.setAlarm(Math.min(...deadlines));
    }
}

/** The part of a completed job's status that is worth keeping. */
const resultOf = ({
    runId,
    jobId,
    runAttempt,
    action,
    conclusion,
    startedAt,
    completedAt,
}: JobStatusMessage): JobResult => ({
    runId,
    jobId,
    runAttempt,
    action,
    ...(conclusion === undefined ? {} : { conclusion }),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(completedAt === undefined ? {} : { completedAt }),
});

const attachment = (socket: WebSocket) => socket.deserializeAttachment() as Connection;

const setPause = (
    socket: WebSocket,
    { pauseId, pausedUntil }: Pick<Connection, "pauseId" | "pausedUntil">,
) => socket.serializeAttachment({ ...attachment(socket), pauseId, pausedUntil });

const deadline = ({ authenticated, lastSeen }: Connection) =>
    lastSeen + (authenticated ? OFFLINE_AFTER_MS : AUTH_TIMEOUT_MS);

/** Close codes `WebSocket.close()` accepts. */
const canSend = (code: number) => code === CloseCode.Normal || (code >= 3000 && code <= 4999);

const send = (socket: WebSocket, message: WorkerMessage) => socket.send(JSON.stringify(message));

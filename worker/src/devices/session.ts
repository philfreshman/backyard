import { DurableObject } from "cloudflare:workers";
import { randomToken } from "../encoding";
import type { Env } from "../index";
import { verifyDeviceSignature } from "../links/device-key";
import { RunApprovals } from "./approvals";
import {
  AUTH_TIMEOUT_MS,
  CloseCode,
  connectMessage,
  type JobMessage,
  type JobStatusMessage,
  OFFLINE_AFTER_MS,
  parseDeviceMessage,
  type RunApproval,
  type WorkerMessage,
} from "./protocol";

/** Per-socket state, kept as the WebSocket attachment so it survives hibernation. */
interface Connection {
  deviceId: string;
  nonce: string;
  authenticated: boolean;
  /** Last time the device was heard from, or when it connected. */
  lastSeen: number;
}

/**
 * One instance per device (named by device ID). Holds the device's WebSocket, authenticates it
 * with a signed challenge, tracks its heartbeat, pushes job messages to it and remembers the
 * runs `pick` approved for it.
 */
export class DeviceSession extends DurableObject<Env> {
  private readonly approvals = new RunApprovals(this.ctx.storage);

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
      socket.serializeAttachment({ ...connection, authenticated: true, lastSeen: Date.now() });
      send(socket, { type: "ready" });
      await this.scheduleCheck();
      return;
    }

    socket.serializeAttachment({ ...connection, lastSeen: Date.now() });
    if (message.type === "ping") send(socket, { type: "pong" });
  }

  /** Completes the closing handshake the device started. */
  override async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
    // Codes like 1005 ("no code given") and 1006 (abnormal) may be received but never sent.
    socket.close(canSend(code) ? code : CloseCode.Normal, reason);
  }

  /** Closes sockets that missed their deadline and schedules the next check. */
  override async alarm(): Promise<void> {
    const now = Date.now();
    for (const socket of this.ctx.getWebSockets()) {
      if (deadline(attachment(socket)) <= now) socket.close(CloseCode.Timeout, "timed out");
    }
    await this.scheduleCheck();
  }

  /** Whether an authenticated device is connected and its heartbeat isn't overdue. */
  async isOnline(): Promise<boolean> {
    return this.onlineSocket() !== undefined;
  }

  /** Records a run `pick` approved and tells the device to prepare it (pre-pull the image). */
  async approveRun(approval: RunApproval): Promise<void> {
    await this.approvals.add(approval);
    this.sendToDevice({ type: "prepare", ...approval });
    await this.scheduleCheck();
  }

  /** The approval for a run, if `pick` approved it for this device and it hasn't expired. */
  async approvedRun(runId: number): Promise<RunApproval | undefined> {
    return this.approvals.get(runId);
  }

  /** Sends a job to the device. Returns false if the device is offline. */
  async pushJob(job: JobMessage): Promise<boolean> {
    return this.sendToDevice({ type: "job", ...job });
  }

  /** Forwards a job's progress to the device. Returns false if the device is offline. */
  async pushJobStatus(status: JobStatusMessage): Promise<boolean> {
    return this.sendToDevice({ type: "job_status", ...status });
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
      if (socket !== current) socket.close(CloseCode.Replaced, "replaced by a new connection");
    }
  }

  /** Schedules the alarm for the next socket deadline or approval expiry, sweeping expired ones. */
  private async scheduleCheck(): Promise<void> {
    const nextApprovalExpiry = await this.approvals.sweep();
    const deadlines = this.ctx.getWebSockets().map((socket) => deadline(attachment(socket)));
    if (nextApprovalExpiry !== undefined) deadlines.push(nextApprovalExpiry);
    if (deadlines.length === 0) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.min(...deadlines));
  }
}

const attachment = (socket: WebSocket) => socket.deserializeAttachment() as Connection;

const deadline = ({ authenticated, lastSeen }: Connection) =>
  lastSeen + (authenticated ? OFFLINE_AFTER_MS : AUTH_TIMEOUT_MS);

/** Close codes `WebSocket.close()` accepts. */
const canSend = (code: number) => code === CloseCode.Normal || (code >= 3000 && code <= 4999);

const send = (socket: WebSocket, message: WorkerMessage) => socket.send(JSON.stringify(message));

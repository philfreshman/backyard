import { env, exports } from "cloudflare:workers";
import { deviceIdFor } from "../../src/links/device-key";
import { createDevice } from "./device";

type Device = Awaited<ReturnType<typeof createDevice>>;

/** A device key pair registered in the link registry, as after linking. */
export async function registeredDevice(): Promise<Device & { id: string }> {
    const device = await createDevice();
    const id = await deviceIdFor(device.publicKey);
    await env.LINKS.get(env.LINKS.idFromName("registry")).putDevice(id, {
        publicKey: device.publicKey,
    });
    return { ...device, id };
}

export const connectRequest = (deviceId: string, headers: HeadersInit = { upgrade: "websocket" }) =>
    exports.default.fetch(
        new Request(`https://worker.test/devices/connect?device=${deviceId}`, { headers }),
    );

export type Message = Record<string, unknown>;

/** The device's end of the WebSocket, with awaitable incoming messages and close. */
export async function openSocket(deviceId: string) {
    const response = await connectRequest(deviceId);
    const socket = response.webSocket;
    if (!socket) throw new Error(`expected a WebSocket, got ${response.status}`);
    socket.accept();

    const inbox: Message[] = [];
    const waiting: ((message: Message) => void)[] = [];
    socket.addEventListener("message", (event: MessageEvent) => {
        const message = JSON.parse(event.data as string) as Message;
        const waiter = waiting.shift();
        if (waiter) waiter(message);
        else inbox.push(message);
    });
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
        socket.addEventListener("close", (event) =>
            resolve({ code: event.code, reason: event.reason }),
        ),
    );

    return {
        socket,
        closed,
        next: (): Promise<Message> => {
            const queued = inbox.shift();
            return queued
                ? Promise.resolve(queued)
                : new Promise((resolve) => waiting.push(resolve));
        },
        send: (message: Message) => socket.send(JSON.stringify(message)),
    };
}

type Connection = Awaited<ReturnType<typeof openSocket>>;

export async function answerChallenge(connection: Connection, device: Device & { id: string }) {
    const challenge = await connection.next();
    connection.send({
        type: "auth",
        signature: await device.sign(`backyard-ci:connect:${device.id}:${challenge.nonce}`),
    });
}

/** Connects and completes the challenge/response handshake. */
export async function connectAuthenticated(device: Device & { id: string }) {
    const connection = await openSocket(device.id);
    await answerChallenge(connection, device);
    const ready = await connection.next();
    if (ready.type !== "ready") throw new Error(`handshake failed: ${JSON.stringify(ready)}`);
    return connection;
}

export const deviceSession = (deviceId: string) =>
    env.DEVICES.get(env.DEVICES.idFromName(deviceId));

import { verifySignature } from "./signature";
import {
    MalformedPayloadError,
    parseUninstall,
    parseWorkflowJobEvent,
    type WorkflowJobEvent,
} from "./workflow-job";

export interface WebhookDependencies {
    /** The App's webhook secret. */
    secret: string;
    /** Hands a backyard job event to the linked device. */
    routeJob: (event: WorkflowJobEvent) => Promise<void>;
    /** Forgets the link of an installation that was uninstalled. */
    onUninstall: (installationId: number) => Promise<void>;
}

/**
 * Receives a GitHub webhook delivery. Only signed deliveries are parsed; nothing is persisted.
 */
export async function handleWebhook(
    request: Request,
    { secret, routeJob, onUninstall }: WebhookDependencies,
): Promise<Response> {
    const body = await request.arrayBuffer();
    if (!(await verifySignature(secret, body, request.headers.get("x-hub-signature-256")))) {
        return new Response("invalid signature", { status: 401 });
    }

    const eventName = request.headers.get("x-github-event");
    let event: WorkflowJobEvent | null;
    let uninstalled: number | null;
    try {
        const payload: unknown = JSON.parse(new TextDecoder().decode(body));
        event = parseWorkflowJobEvent(eventName, payload);
        uninstalled = parseUninstall(eventName, payload);
    } catch (error) {
        if (error instanceof SyntaxError || error instanceof MalformedPayloadError) {
            return new Response("malformed payload", { status: 400 });
        }
        throw error;
    }

    if (event) await routeJob(event);
    else if (uninstalled !== null) await onUninstall(uninstalled);
    else return new Response(null, { status: 204 });
    return new Response(null, { status: 202 });
}

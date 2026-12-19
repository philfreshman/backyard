import { verifySignature } from "./signature";
import {
  MalformedPayloadError,
  parseWorkflowJobEvent,
  type WorkflowJobEvent,
} from "./workflow-job";

export interface WebhookDependencies {
  /** The App's webhook secret. */
  secret: string;
  /** Hands a backyard job event to the linked device. */
  routeJob: (event: WorkflowJobEvent) => Promise<void>;
}

/**
 * Receives a GitHub webhook delivery. Only signed deliveries are parsed; nothing is persisted.
 */
export async function handleWebhook(
  request: Request,
  { secret, routeJob }: WebhookDependencies,
): Promise<Response> {
  const body = await request.arrayBuffer();
  if (!(await verifySignature(secret, body, request.headers.get("x-hub-signature-256")))) {
    return new Response("invalid signature", { status: 401 });
  }

  let event: WorkflowJobEvent | null;
  try {
    const payload: unknown = JSON.parse(new TextDecoder().decode(body));
    event = parseWorkflowJobEvent(request.headers.get("x-github-event"), payload);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof MalformedPayloadError) {
      return new Response("malformed payload", { status: 400 });
    }
    throw error;
  }

  if (!event) return new Response(null, { status: 204 });

  await routeJob(event);
  return new Response(null, { status: 202 });
}

const SIGNATURE_PATTERN = /^sha256=([0-9a-f]{64})$/i;

/**
 * Checks a GitHub `X-Hub-Signature-256` header against the raw request body.
 * The comparison runs in constant time via WebCrypto's HMAC verify.
 */
export async function verifySignature(
    secret: string,
    body: string | ArrayBuffer,
    header: string | null,
): Promise<boolean> {
    const digest = header?.match(SIGNATURE_PATTERN)?.[1];
    if (!digest) return false;

    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["verify"],
    );
    const data = typeof body === "string" ? encoder.encode(body) : body;
    return crypto.subtle.verify("HMAC", key, hexToBytes(digest), data);
}

function hexToBytes(hex: string): Uint8Array {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) {
        bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
}

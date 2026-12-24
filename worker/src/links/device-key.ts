import { decodeBase64Url, encodeBase64Url } from "../encoding";

/**
 * Devices identify themselves with an Ed25519 key pair kept in the OS keychain.
 * The device ID is the SHA-256 of the raw public key, so it can't be claimed without the key.
 */
export async function deviceIdFor(publicKey: Uint8Array): Promise<string> {
    return encodeBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", publicKey)));
}

/** Verifies a base64url Ed25519 signature. Malformed keys or signatures count as invalid. */
export async function verifyDeviceSignature(
    publicKey: Uint8Array,
    message: string,
    signature: string,
): Promise<boolean> {
    const signatureBytes = decodeBase64Url(signature);
    if (!signatureBytes) return false;
    try {
        const key = await crypto.subtle.importKey("raw", publicKey, { name: "Ed25519" }, false, [
            "verify",
        ]);
        return await crypto.subtle.verify(
            "Ed25519",
            key,
            signatureBytes,
            new TextEncoder().encode(message),
        );
    } catch {
        return false;
    }
}

/** Whether `value` has the shape of a device ID (base64url of a 32-byte digest). */
export const isDeviceId = (value: string): boolean => decodeBase64Url(value)?.length === 32;

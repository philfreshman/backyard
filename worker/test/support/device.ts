import { encodeBase64Url } from "../../src/encoding";

/** A device key pair as the desktop app holds it. */
export async function createDevice() {
    const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
        "sign",
        "verify",
    ])) as CryptoKeyPair;
    const publicKey = new Uint8Array(
        (await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer,
    );

    return {
        publicKey,
        publicKeyText: encodeBase64Url(publicKey),
        async sign(message: string): Promise<string> {
            const signature = await crypto.subtle.sign(
                "Ed25519",
                keys.privateKey,
                new TextEncoder().encode(message),
            );
            return encodeBase64Url(new Uint8Array(signature));
        },
    };
}

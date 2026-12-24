import { encodeBase64Url } from "../../src/encoding";

const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

const toPem = (label: string, der: Uint8Array) => {
    const base64 = btoa(String.fromCharCode(...der));
    const lines = base64.match(/.{1,64}/g)?.join("\n");
    return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----\n`;
};

/** A fresh RSA key pair, generated per test run so no key is ever committed. */
export async function createRsaKey(kid = "test-key") {
    const keys = (await crypto.subtle.generateKey(
        { ...RS256, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
        true,
        ["sign", "verify"],
    )) as CryptoKeyPair;
    const pkcs8 = new Uint8Array(
        (await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer,
    );
    // A 2048-bit PKCS#8 key is a fixed 26-byte header around the PKCS#1 key GitHub hands out.
    if (pkcs8[22] !== 0x04) throw new Error("unexpected PKCS#8 layout");
    const pkcs1 = pkcs8.slice(26);
    const jwk = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;

    return {
        kid,
        publicKey: keys.publicKey,
        jwk: { ...jwk, kid, alg: "RS256", use: "sig" },
        pkcs8Pem: toPem("PRIVATE KEY", pkcs8),
        pkcs1Pem: toPem("RSA PRIVATE KEY", pkcs1),
        /** Signs a JWT with this key. */
        async sign(claims: Record<string, unknown>, header: Record<string, unknown> = {}) {
            const json = (value: unknown) =>
                encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
            const input = `${json({ alg: "RS256", typ: "JWT", kid, ...header })}.${json(claims)}`;
            const signature = await crypto.subtle.sign(
                RS256,
                keys.privateKey,
                new TextEncoder().encode(input),
            );
            return `${input}.${encodeBase64Url(new Uint8Array(signature))}`;
        },
    };
}

export type RsaKey = Awaited<ReturnType<typeof createRsaKey>>;

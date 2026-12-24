import { decodeBase64Url, encodeBase64Url } from "./encoding";

export const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

export interface DecodedJwt {
    header: Record<string, unknown>;
    claims: Record<string, unknown>;
    signingInput: Uint8Array;
    signature: Uint8Array;
}

/** Splits and decodes a compact JWS. Returns `null` for anything malformed. Does not verify. */
export function decodeJwt(token: string): DecodedJwt | null {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [header, claims, signature] = parts.map((part) => decodeBase64Url(part ?? ""));
    if (!header || !claims || !signature) return null;
    try {
        const decoded = {
            header: JSON.parse(new TextDecoder().decode(header)) as unknown,
            claims: JSON.parse(new TextDecoder().decode(claims)) as unknown,
        };
        if (!isObject(decoded.header) || !isObject(decoded.claims)) return null;
        return {
            header: decoded.header,
            claims: decoded.claims,
            signingInput: new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
            signature,
        };
    } catch {
        return null;
    }
}

/** Signs `claims` as an RS256 JWT. */
export async function signRs256Jwt(claims: object, privateKey: CryptoKey): Promise<string> {
    const json = (value: object) =>
        encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
    const input = `${json({ alg: "RS256", typ: "JWT" })}.${json(claims)}`;
    const signature = await crypto.subtle.sign(RS256, privateKey, new TextEncoder().encode(input));
    return `${input}.${encodeBase64Url(new Uint8Array(signature))}`;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

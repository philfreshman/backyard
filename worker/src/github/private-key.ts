import { RS256 } from "../jwt";

// DER prefix that wraps a PKCS#1 RSAPrivateKey into PKCS#8 (rsaEncryption, no parameters).
const PKCS8_RSA_ALGORITHM = [
    0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
    0x05, 0x00,
];

/**
 * Imports the App's private key for RS256 signing. GitHub hands out PKCS#1
 * (`BEGIN RSA PRIVATE KEY`), WebCrypto only takes PKCS#8, so PKCS#1 keys are wrapped first.
 */
export async function importAppPrivateKey(pem: string): Promise<CryptoKey> {
    const match = pem.match(/-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END/);
    if (!match?.[2]) throw new Error("GITHUB_APP_PRIVATE_KEY is not a PEM private key");
    const der = Uint8Array.from(atob(match[2].replace(/\s+/g, "")), (c) => c.charCodeAt(0));
    const pkcs8 = match[1] ? wrapPkcs1(der) : der;
    return crypto.subtle.importKey("pkcs8", pkcs8, RS256, false, ["sign"]);
}

function wrapPkcs1(pkcs1: Uint8Array): Uint8Array {
    const octetString = derElement(0x04, pkcs1);
    return derElement(0x30, concat(new Uint8Array(PKCS8_RSA_ALGORITHM), octetString));
}

function derElement(tag: number, content: Uint8Array): Uint8Array {
    return concat(new Uint8Array([tag, ...derLength(content.length)]), content);
}

function derLength(length: number): number[] {
    if (length < 0x80) return [length];
    const bytes: number[] = [];
    for (let rest = length; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
    return [0x80 | bytes.length, ...bytes];
}

const concat = (a: Uint8Array, b: Uint8Array) => {
    const out = new Uint8Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
};

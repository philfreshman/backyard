const BASE64URL = /^[A-Za-z0-9_-]*$/;

/** Unpadded base64url (RFC 4648 §5), as used for nonces, device keys and signatures. */
export function encodeBase64Url(bytes: Uint8Array): string {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decodes unpadded base64url; returns `null` for anything else. */
export function decodeBase64Url(text: string): Uint8Array | null {
    if (!BASE64URL.test(text) || text.length % 4 === 1) return null;
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** `byteLength` random bytes, base64url-encoded. */
export function randomToken(byteLength = 32): string {
    return encodeBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

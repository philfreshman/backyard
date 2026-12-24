import { createHash, createPublicKey, type KeyObject, verify } from "node:crypto";

/** Tauri signs like minisign does (https://jedisct1.github.io/minisign/#signature-format). */
const SIGNATURE_KIND = "ED";
const KEY_KIND = "Ed";
const KIND_LENGTH = 2;
const KEY_ID_LENGTH = 8;
const KEY_LENGTH = 32;
const SIGNATURE_LENGTH = 64;
const TRUSTED_COMMENT = "trusted comment: ";
/** What Node expects in front of the 32 bytes of an Ed25519 public key. */
const ED25519_KEY_HEADER = Buffer.from("302a300506032b6570032100", "hex");

interface Block {
    kind: string;
    keyId: Buffer;
    content: Buffer;
}

export interface UpdatePublicKey {
    id: Buffer;
    key: KeyObject;
}

/** Reads what `tauri signer generate` writes to the `.pub` file. Null if it is something else. */
export function readPublicKey(text: string): UpdatePublicKey | null {
    const [, line] = decodedLines(text);
    const block = readBlock(line, KEY_LENGTH);
    if (block?.kind !== KEY_KIND) return null;
    const der = Buffer.concat([ED25519_KEY_HEADER, block.content]);
    return { id: block.keyId, key: createPublicKey({ key: der, format: "der", type: "spki" }) };
}

export interface UpdateSignature {
    keyId: Buffer;
    /** The version the file was signed for. */
    version: string | null;
    isRightFor(file: Buffer, publicKey: UpdatePublicKey): boolean;
}

/** Reads a `.sig` file. Null if it is something else. */
export function readSignature(text: string): UpdateSignature | null {
    const [, line, commentLine, commentSignatureLine] = decodedLines(text);
    const block = readBlock(line, SIGNATURE_LENGTH);
    if (block?.kind !== SIGNATURE_KIND || !commentLine?.startsWith(TRUSTED_COMMENT)) return null;
    const comment = commentLine.slice(TRUSTED_COMMENT.length);
    // The version is in the comment, so the comment has a signature of its own.
    const signedComment = Buffer.concat([block.content, Buffer.from(comment)]);
    const commentSignature = Buffer.from(commentSignatureLine ?? "", "base64");
    return {
        keyId: block.keyId,
        version: /(?:^|\t)version:([^\t]+)/.exec(comment)?.[1] ?? null,
        isRightFor: (file, { key }) =>
            verify(null, createHash("blake2b512").update(file).digest(), key, block.content) &&
            verify(null, signedComment, key, commentSignature),
    };
}

const decodedLines = (text: string) => Buffer.from(text, "base64").toString().split("\n");

function readBlock(line: string | undefined, contentLength: number): Block | null {
    const bytes = Buffer.from(line ?? "", "base64");
    if (bytes.length !== KIND_LENGTH + KEY_ID_LENGTH + contentLength) return null;
    return {
        kind: bytes.subarray(0, KIND_LENGTH).toString(),
        keyId: bytes.subarray(KIND_LENGTH, KIND_LENGTH + KEY_ID_LENGTH),
        content: bytes.subarray(KIND_LENGTH + KEY_ID_LENGTH),
    };
}

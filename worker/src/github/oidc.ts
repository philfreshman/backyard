import { decodeJwt, RS256 } from "../jwt";
import type { Jwk } from "./jwks";

const ISSUER = "https://token.actions.githubusercontent.com";
export const AUDIENCE = "backyard-ci";

/** The token is not a valid GitHub Actions OIDC token for backyard-ci. */
export class InvalidTokenError extends Error {}

/** What a verified token says about the run that requested it. */
export interface ActionsTokenClaims {
    runId: number;
    repository: string;
    repositoryId: number;
}

export interface VerifyOptions {
    /** GitHub's signing keys; called with the token's `kid`. */
    keys: (kid?: string) => Promise<Jwk[]>;
    now: () => number;
}

/**
 * Verifies a GitHub Actions OIDC token: RS256 signature against GitHub's JWKS, issuer,
 * audience `backyard-ci`, expiry and not-before.
 */
export async function verifyActionsToken(
    token: string,
    { keys, now }: VerifyOptions,
): Promise<ActionsTokenClaims> {
    const jwt = decodeJwt(token);
    if (!jwt) throw new InvalidTokenError("malformed token");
    if (jwt.header.alg !== "RS256") throw new InvalidTokenError("unsupported algorithm");

    const kid = typeof jwt.header.kid === "string" ? jwt.header.kid : undefined;
    const jwk = (await keys(kid)).find((key) => key.kid === kid);
    if (!jwk) throw new InvalidTokenError("unknown signing key");
    const key = await crypto.subtle.importKey("jwk", jwk, RS256, false, ["verify"]);
    if (!(await crypto.subtle.verify(RS256, key, jwt.signature, jwt.signingInput))) {
        throw new InvalidTokenError("invalid signature");
    }

    const { claims } = jwt;
    const seconds = now() / 1000;
    if (claims.iss !== ISSUER) throw new InvalidTokenError("wrong issuer");
    if (!hasAudience(claims.aud)) throw new InvalidTokenError("wrong audience");
    if (typeof claims.exp !== "number" || claims.exp <= seconds) {
        throw new InvalidTokenError("expired");
    }
    if (typeof claims.nbf === "number" && claims.nbf > seconds) {
        throw new InvalidTokenError("not valid yet");
    }

    return {
        runId: numericClaim(claims.run_id, "run_id"),
        repository: stringClaim(claims.repository, "repository"),
        repositoryId: numericClaim(claims.repository_id, "repository_id"),
    };
}

const hasAudience = (aud: unknown) =>
    aud === AUDIENCE || (Array.isArray(aud) && aud.includes(AUDIENCE));

function numericClaim(value: unknown, name: string): number {
    // GitHub sends numeric IDs as strings.
    if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value)) {
        throw new InvalidTokenError(`invalid ${name}`);
    }
    return Number(value);
}

function stringClaim(value: unknown, name: string): string {
    if (typeof value !== "string" || value === "") throw new InvalidTokenError(`invalid ${name}`);
    return value;
}

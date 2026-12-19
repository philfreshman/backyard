const JWKS_URL = "https://token.actions.githubusercontent.com/.well-known/jwks";
const MAX_AGE_MS = 60 * 60_000;

export type Jwk = JsonWebKey & { kid?: string };

/** GitHub Actions' OIDC signing keys, cached for an hour and refreshed on unknown key IDs. */
export class JwksCache {
  private cached?: { keys: Jwk[]; fetchedAt: number };

  constructor(
    private readonly fetchFn: (url: string) => Promise<Response> = (url) => fetch(url),
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** The current keys. Passing a `kid` that isn't cached forces a refresh (key rotation). */
  async keys(kid?: string): Promise<Jwk[]> {
    const fresh = this.cached && this.now() - this.cached.fetchedAt <= MAX_AGE_MS;
    const knowsKid = kid === undefined || this.cached?.keys.some((key) => key.kid === kid);
    if (this.cached && fresh && knowsKid) return this.cached.keys;

    const response = await this.fetchFn(JWKS_URL);
    if (!response.ok) throw new Error(`GitHub JWKS answered ${response.status}`);
    const { keys } = (await response.json()) as { keys: Jwk[] };
    this.cached = { keys, fetchedAt: this.now() };
    return keys;
  }
}

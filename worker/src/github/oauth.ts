const TOKEN_URL = "https://github.com/login/oauth/access_token";
const API_URL = "https://api.github.com";
const PAGE_SIZE = 100;

/** The installer couldn't be identified, or can't access the installation. */
export class InstallerNotVerifiedError extends Error {}

export interface OAuthCredentials {
    clientId: string;
    clientSecret: string;
}

type Fetch = typeof fetch;

/** Identifies the user who installed the App, from the OAuth code GitHub hands the setup URL. */
export class GitHubOAuth {
    constructor(
        private readonly credentials: OAuthCredentials,
        // Wrapped, because Workers' `fetch` throws when called as a method of another object.
        private readonly fetchFn: Fetch = (input, init) => fetch(input, init),
    ) {}

    /**
     * Returns the installer's numeric user ID, after checking they can access the installation.
     * Without that check anyone could put a victim's installation ID next to their own code.
     */
    async resolveInstaller(code: string, installationId: number): Promise<number> {
        const token = await this.exchangeCode(code);
        const user = await this.api<{ id: number }>(token, "/user");
        if (!(await this.canAccessInstallation(token, installationId))) {
            throw new InstallerNotVerifiedError("user can't access this installation");
        }
        return user.id;
    }

    private async exchangeCode(code: string): Promise<string> {
        const response = await this.fetchFn(TOKEN_URL, {
            method: "POST",
            headers: { accept: "application/json", "content-type": "application/json" },
            body: JSON.stringify({
                client_id: this.credentials.clientId,
                client_secret: this.credentials.clientSecret,
                code,
            }),
        });
        const body = (await response.json()) as { access_token?: string };
        if (!response.ok || !body.access_token) {
            throw new InstallerNotVerifiedError("OAuth code was rejected");
        }
        return body.access_token;
    }

    private async canAccessInstallation(token: string, installationId: number): Promise<boolean> {
        for (let page = 1; ; page++) {
            const { installations } = await this.api<{ installations: { id: number }[] }>(
                token,
                `/user/installations?per_page=${PAGE_SIZE}&page=${page}`,
            );
            if (installations.some(({ id }) => id === installationId)) return true;
            if (installations.length < PAGE_SIZE) return false;
        }
    }

    private async api<T>(token: string, path: string): Promise<T> {
        const response = await this.fetchFn(`${API_URL}${path}`, {
            headers: {
                accept: "application/vnd.github+json",
                authorization: `Bearer ${token}`,
                "user-agent": "backyard-ci",
                "x-github-api-version": "2022-11-28",
            },
        });
        if (!response.ok) throw new Error(`GitHub API ${path} answered ${response.status}`);
        return (await response.json()) as T;
    }
}

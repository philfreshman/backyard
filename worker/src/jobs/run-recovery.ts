import { DurableObject } from "cloudflare:workers";
import { loadConfig } from "../config";
import { GitHubAppClient } from "../github/app-client";
import type { Env } from "../index";
import { type Move, Recovery, type RecoveryRequest } from "./recovery";

/** One instance per run ID: drives that run's cancel/re-run with alarms. */
export class RunRecovery extends DurableObject<Env> {
    private readonly recovery = new Recovery(this.ctx.storage, {
        cancelRun: (run) => this.github().cancelRun(run),
        rerunRun: (run) => this.github().rerunRun(run),
    });

    async start(request: RecoveryRequest): Promise<void> {
        await this.schedule(await this.recovery.start(request));
    }

    /** The request in progress, if any (for tests and debugging). */
    pending(): Promise<RecoveryRequest | undefined> {
        return this.recovery.pending();
    }

    /** Why the run was moved to GitHub, if it was in the last day. */
    move(): Promise<Move | undefined> {
        return this.recovery.move();
    }

    override async alarm(): Promise<void> {
        await this.schedule(await this.recovery.step());
    }

    private async schedule(at: number | undefined): Promise<void> {
        if (at !== undefined) await this.ctx.storage.setAlarm(at);
    }

    private github(): GitHubAppClient {
        return new GitHubAppClient(loadConfig(this.env).github);
    }
}

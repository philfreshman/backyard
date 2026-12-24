import type { RunApproval } from "./protocol";

/** Approvals outlive the longest a job can wait in GitHub's queue. */
export const APPROVAL_TTL_MS = 24 * 60 * 60_000;
/** The image is only needed to pre-pull and start the first job. */
export const IMAGE_TTL_MS = 10 * 60_000;

/**
 * How many runs are looked up on GitHub at once. Each takes three requests, and Cloudflare limits
 * the requests one message may cause.
 */
const MAX_RUN_CHECKS = 10;

const PREFIX = "run:";

interface StoredApproval extends RunApproval {
    approvedAt: number;
    /** GitHub has finished the run. The approval stays, because the run's jobs can be re-run. */
    over?: boolean;
}

/** Whether GitHub has finished a run, so that no job of it is still to come. */
export type IsRunOver = (repository: string, runId: number) => Promise<boolean>;

/** Runs `pick` approved for one device, in that device's Durable Object storage. */
export class RunApprovals {
    constructor(
        private readonly storage: DurableObjectStorage,
        private readonly now: () => number = () => Date.now(),
    ) {}

    async add(approval: RunApproval): Promise<void> {
        await this.storage.put<StoredApproval>(key(approval.runId), {
            ...approval,
            approvedAt: this.now(),
        });
    }

    /** The approval for a run, without its image once that has expired. */
    async get(runId: number): Promise<RunApproval | undefined> {
        const stored = await this.storage.get<StoredApproval>(key(runId));
        if (!stored || this.expired(stored)) return undefined;
        const { approvedAt, over, image, ...approval } = stored;
        return image && this.now() - approvedAt < IMAGE_TTL_MS ? { ...approval, image } : approval;
    }

    /**
     * How many approved runs may still send jobs. A run that couldn't be looked up counts too:
     * waiting too long is better than leaving a job without its machine.
     */
    async countOpen(isRunOver: IsRunOver): Promise<number> {
        const toCheck = (await this.open()).slice(0, MAX_RUN_CHECKS);
        await Promise.all(
            toCheck.map(async (approval) => {
                if (await isOverIfKnown(approval, isRunOver)) await this.markOver(approval);
            }),
        );
        // Read again: runs may have been approved while GitHub was asked.
        return (await this.open()).length;
    }

    /** A job of the run was started, so a finished run was re-run without asking `pick`. */
    async reopen(runId: number): Promise<void> {
        const stored = await this.storage.get<StoredApproval>(key(runId));
        if (stored?.over) await this.storage.put(key(runId), { ...stored, over: false });
    }

    private async markOver({ runId, approvedAt }: StoredApproval): Promise<void> {
        const stored = await this.storage.get<StoredApproval>(key(runId));
        // An approval that was renewed meanwhile belongs to a newer attempt of the run.
        if (stored?.approvedAt !== approvedAt) return;
        await this.storage.put(key(runId), { ...stored, over: true });
    }

    private async open(): Promise<StoredApproval[]> {
        const approvals = await this.storage.list<StoredApproval>({ prefix: PREFIX });
        return [...approvals.values()].filter(
            (approval) => !approval.over && !this.expired(approval),
        );
    }

    /** Deletes expired approvals; returns when the next one expires. */
    async sweep(): Promise<number | undefined> {
        const approvals = await this.storage.list<StoredApproval>({ prefix: PREFIX });
        const expired = [...approvals].filter(([, approval]) => this.expired(approval));
        await this.storage.delete(expired.map(([k]) => k));
        const remaining = [...approvals.values()].filter((approval) => !this.expired(approval));
        return remaining.length > 0
            ? Math.min(...remaining.map((approval) => approval.approvedAt + APPROVAL_TTL_MS))
            : undefined;
    }

    private expired({ approvedAt }: StoredApproval): boolean {
        return this.now() - approvedAt >= APPROVAL_TTL_MS;
    }
}

const key = (runId: number) => `${PREFIX}${runId}`;

async function isOverIfKnown(
    { repository, runId }: StoredApproval,
    isRunOver: IsRunOver,
): Promise<boolean> {
    try {
        return await isRunOver(repository, runId);
    } catch (error) {
        console.error(`looking up run ${runId} failed`, error);
        return false;
    }
}

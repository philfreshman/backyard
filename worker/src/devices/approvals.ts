import type { RunApproval } from "./protocol";

/** Approvals outlive the longest a job can wait in GitHub's queue. */
export const APPROVAL_TTL_MS = 24 * 60 * 60_000;
/** The image is only needed to pre-pull and start the first job. */
export const IMAGE_TTL_MS = 10 * 60_000;

const PREFIX = "run:";

interface StoredApproval extends RunApproval {
  approvedAt: number;
}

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
    const { approvedAt, image, ...approval } = stored;
    return image && this.now() - approvedAt < IMAGE_TTL_MS ? { ...approval, image } : approval;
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

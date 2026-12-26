/**
 * Runs `task` one at a time. Asked for while it runs, it runs once more afterwards, so what it shows
 * in the end is never older than the last request. `isOutdated` tells it that this is the case.
 */
export function oneAtATime(task: (isOutdated: () => boolean) => Promise<unknown>): () => void {
    let isRunning = false;
    let isWantedAgain = false;

    const run = async () => {
        if (isRunning) {
            isWantedAgain = true;
            return;
        }
        isRunning = true;
        do {
            isWantedAgain = false;
            // The task shows its own failures.
            await task(() => isWantedAgain).catch(() => {});
        } while (isWantedAgain);
        isRunning = false;
    };
    return () => void run();
}

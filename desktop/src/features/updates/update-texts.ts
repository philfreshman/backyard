import type { UpdatePhase, UpdatePlace, UpdateProblem, UpdateView } from "../../api";

export type UpdateAction = "install" | "retry" | "keepTakingRuns" | "notNow" | "check" | "download";

/** What the app is doing about updates. Empty if only the problem is worth saying. */
export function statusText(view: UpdateView): string {
    const { phase, currentVersion } = view;
    const update = updateName(view);
    switch (phase.state) {
        case "off":
            return phase.reason === "noKey"
                ? "This version can't update itself yet. New versions are on GitHub."
                : "This copy runs from a build folder, so it doesn't update itself.";
        case "notChecked":
            return view.problem ? "" : "Backyard hasn't looked for a new version yet.";
        case "checking":
            return "Looking for a new version.";
        case "upToDate":
            return view.updated
                ? `Backyard was updated to ${currentVersion}. This is the newest version.`
                : "This is the newest version.";
        case "available":
            return `${update} is available.${placeText(phase.place)}`;
        case "downloading":
            return `Downloading ${update}.`;
        case "waiting":
            return `${update} is downloaded. ${
                phase.oldWorker
                    ? "The Backyard server is an older version that can't hold back new runs, so the update waits until no job has come here for half an hour."
                    : "It installs as soon as no job is running and you haven't used this window for half an hour. After four hours of waiting, new runs go to GitHub until it is installed."
            }`;
        case "finishing":
            return `New runs go to GitHub until ${update} is installed. ${unfinishedText(phase)}`;
        case "installing":
            return `Installing ${update}. Backyard restarts in a moment.`;
    }
}

function placeText(place: UpdatePlace): string {
    switch (place) {
        case "replaceable":
            return "";
        case "needsPermission":
            return " Your user account can't change the app where it is, so installing it asks for an administrator's password.";
        case "readOnly":
            return " The app can't be replaced where it runs now. Quit Backyard, move it to the Applications folder and open it there.";
        case "byHand":
            return " Backyard can't replace itself the way it is installed here. Download the new version and install it like the first time.";
    }
}

function unfinishedText({ jobs, openRuns }: Extract<UpdatePhase, { state: "finishing" }>): string {
    if (jobs > 0) return `Waiting for ${count(jobs, "job")} on this machine to end.`;
    if (openRuns) return `Waiting for ${count(openRuns, "run")} that may still send a job here.`;
    return "Waiting for the last answers.";
}

const count = (number: number, noun: string) => `${number} ${noun}${number === 1 ? "" : "s"}`;

/** What went wrong and what happens next. */
export function problemText({ kind, detail }: UpdateProblem, isAutomatic: boolean): string {
    switch (kind) {
        case "check":
            return `Backyard couldn't look for a new version: ${detail}. It tries again by itself.`;
        case "download":
            return `The download failed: ${detail}.${isAutomatic ? " Backyard tries again by itself." : ""}`;
        case "refused":
            return `The download was refused, because it isn't what the Backyard project signed. Nothing was installed. Reason: ${detail}.`;
        case "install":
            return `The update couldn't be installed: ${detail}. This version keeps working, and doesn't try it again by itself.`;
        case "notStarted":
            return `The update to Backyard ${detail} didn't finish, so this version started again. It doesn't try that update again by itself.`;
    }
}

/** What the user can do, the most important first. */
export function updateActions(view: UpdateView): UpdateAction[] {
    const { phase, automatic, problem } = view;
    switch (phase.state) {
        case "off":
            return ["download"];
        case "notChecked":
        case "upToDate":
            return ["check"];
        case "available": {
            if (phase.place === "readOnly" || phase.place === "byHand")
                return ["check", "download"];
            const isBroken = problem?.kind === "install" || problem?.kind === "notStarted";
            return [
                problem ? "retry" : "install",
                "check",
                ...(isBroken ? ["download" as const] : []),
            ];
        }
        case "waiting":
            if (!phase.oldWorker) return ["install"];
            // An automatic update would start waiting again.
            return automatic ? [] : ["notNow"];
        case "finishing":
            return ["keepTakingRuns"];
        case "checking":
        case "downloading":
        case "installing":
            return [];
    }
}

/** For the dashboard: what needs the user, or keeps new runs away. Null if there is nothing. */
export function bannerText(view: UpdateView): string | null {
    const { problem, phase } = view;
    if (phase.state === "finishing") return statusText(view);
    if (problem && problem.kind !== "check" && problem.kind !== "download") {
        return problemText(problem, view.automatic);
    }
    return phase.state === "available" ? statusText(view) : null;
}

const updateName = ({ offer }: UpdateView) =>
    offer ? `Backyard ${offer.version}` : "The new version";

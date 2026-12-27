import type { ImageAddition, ImageProblem, ImagePull } from "../../api";
import { downloaded } from "../../shared/image-progress";

const PROBLEMS: Record<ImageProblem, string> = {
    noShell: "it has no shell (/bin/sh)",
    notRoot: "it doesn't run as root",
    noCurl: "curl is missing",
    noTar: "tar is missing",
    noCurlAndNoTar: "curl and tar are missing",
    noGzip: "gzip is missing, which its tar needs",
    noCertificates:
        "it doesn't trust the certificate of github.com, usually because ca-certificates is missing",
    runnerDoesNotStart:
        "GitHub's runner doesn't start in it, for example because it is based on Alpine",
};

export function additionText(name: string, addition: ImageAddition): string {
    switch (addition.name) {
        case "added":
            return `Added ${addition.reference}. The dashboard suggests it for your repositories too.`;
        case "alreadyListed":
            return `${addition.reference} is already in the list.`;
        case "cancelled":
            return `Cancelled. ${name} was not added.`;
        case "notFound":
            return `${name} doesn't exist, or needs a login. Backyard downloads images without one.`;
        case "wrongProcessor":
            return `${name} doesn't exist for the kind of processor that this machine has.`;
        case "unfit":
            return `Jobs can't start in ${name}: ${PROBLEMS[addition.problem]}. It was not added. If Backyard downloaded it, you can delete it under "Downloaded by Backyard".`;
    }
}

/** What the check is doing. `pull` is its download, if that is what it is waiting for. */
export function checkText(pull: ImagePull | undefined): string {
    if (!pull) return "Checking whether a job can start in it. This can take some minutes.";
    const { progress } = pull;
    const step = progress.name === "downloading" ? downloaded(progress, false) : "unpacking";
    return `Downloading · ${step}`;
}

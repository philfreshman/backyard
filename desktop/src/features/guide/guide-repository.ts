import type { ChosenRepository, LinkedInstallation } from "../../api";
import { actionButton, paragraph, plainList } from "../../shared/controls";
import { element } from "../../shared/dom";

export interface GithubStepState {
    /** GitHub was opened, and the user is expected to finish there. */
    isWaiting: boolean;
    error: string | null;
}

export const connectGithub = "Connect GitHub";

/** Links the first repository by installing the GitHub App. */
export function githubStep({ isWaiting, error }: GithubStepState, connect: () => void) {
    return [
        paragraph(
            "Install the Backyard App on GitHub and choose the repositories whose jobs may run here. Only runs that you start come to this machine. Everyone else's stay on GitHub.",
        ),
        ...(error === null ? [] : [paragraph(error, "error")]),
        actionButton(isWaiting ? "Open GitHub again" : connectGithub, connect, "primary"),
        ...(isWaiting
            ? [
                  paragraph(
                      "Finish in your browser. GitHub sends you back to Backyard at the end, and the browser may ask whether it may open the app.",
                  ),
              ]
            : []),
    ];
}

export interface RepositoryStepState {
    links: LinkedInstallation[];
    error: string | null;
}

export interface RepositoryStepActions {
    choose(repository: ChosenRepository): void;
    connect(): void;
}

/** Lets the user choose which repository gets its first run here. */
export function repositoryStep(
    { links, error }: RepositoryStepState,
    { choose, connect }: RepositoryStepActions,
): HTMLElement[] {
    const repositories = links.flatMap(({ installationId, repositories: names }) =>
        names.map((name) => ({ installationId, name })),
    );
    if (repositories.length === 0) {
        return [
            paragraph(
                "Backyard is asking GitHub which repositories you chose. If this takes long, the App may not have access to any.",
            ),
            ...(error === null ? [] : [paragraph(error, "error")]),
            actionButton("Choose repositories on GitHub", connect),
        ];
    }
    const items = repositories.map((repository) => {
        const item = element("li", "");
        item.append(actionButton(repository.name, () => choose(repository)));
        return item;
    });
    return [
        paragraph("Which repository should run its first job here? The others can follow later."),
        plainList("guide-repositories", items),
    ];
}

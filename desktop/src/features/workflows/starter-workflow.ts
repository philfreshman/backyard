import type { Creation, Language, Starter, WorkflowApi } from "../../api";
import { actionButton, paragraph } from "../../shared/controls";
import { element } from "../../shared/dom";
import { type AfterHandover, CHECK_AGAIN } from "./workflow-setup";

export type StarterApi = Pick<WorkflowApi, "createWorkflowOnGithub">;

export const LANGUAGE_NAMES: Record<Language, string> = {
    node: "JavaScript or TypeScript",
    python: "Python",
    ruby: "Ruby",
    go: "Go",
    rust: "Rust",
};

const FILL_IN = "Replace its last line with the command that runs your tests.";

/** Shows a workflow for a repository that has none, and takes it to GitHub. */
export function starterView(
    starter: Starter,
    repository: string,
    api: StarterApi,
    after: AfterHandover = CHECK_AGAIN,
): HTMLElement {
    const status = paragraph("");
    status.setAttribute("role", "status");
    const create = async () => {
        try {
            const creation = await api.createWorkflowOnGithub(repository, starter);
            status.textContent = `${creationText(creation, starter)} ${after.nextStep}`;
            after.onHandedOver?.();
        } catch (error) {
            status.textContent = `GitHub was not opened: ${String(error)}`;
        }
    };
    const view = element("section", "starter");
    view.ariaLabel = `Suggested workflow for ${repository}`;
    view.append(
        ...introduction(starter).map((text) => paragraph(text)),
        actionButton("Create this file on GitHub", () => void create(), "primary"),
        // Above the file, so that what it says after a click is in sight.
        status,
        fileView(starter),
    );
    return view;
}

function introduction({ branch, languages, withoutTests }: Starter): string[] {
    if (languages === null) {
        return [
            `Backyard's server is too old and can't tell which language this repository uses. So this is a general workflow. ${FILL_IN}`,
        ];
    }
    if (languages.length === 0) {
        return [
            `Backyard recognised no language in the main folder of this repository. So this is a general workflow. ${FILL_IN}`,
        ];
    }
    const push = branch === null ? "push" : `push to ${branch}`;
    const suggestion = `Backyard found ${namesOf(languages)} and suggests this workflow. It runs your tests when you ${push} and for pull requests. Backyard hasn't tried it with your code, so look through the commands first.`;
    if (withoutTests.length === 0) return [suggestion];
    return [
        suggestion,
        `Backyard couldn't find out how the ${namesOf(withoutTests)} tests run. Put the command where the file says "Replace this line".`,
    ];
}

const namesOf = (languages: Language[]) =>
    new Intl.ListFormat("en-GB").format(languages.map((language) => LANGUAGE_NAMES[language]));

function creationText(creation: Creation, { file }: Starter): string {
    const copied = "The file is in your clipboard, and GitHub opens in your browser.";
    switch (creation) {
        case "filled_in":
            return "GitHub opens in your browser with the file filled in. Commit it there. If the editor is empty, copy the text from here.";
        case "name_filled_in":
            return `${copied} Paste it into the editor there and commit it.`;
        case "workflow_page":
            return `${copied} Choose "set up a workflow yourself" there, replace everything in the editor with it, name the file ${file} and commit it.`;
    }
}

function fileView({ file, text }: Starter): HTMLElement {
    const figure = element("figure", "starter-file");
    const caption = element("figcaption", "");
    caption.append(element("code", "", `.github/workflows/${file}`));
    const content = element("pre", "");
    content.append(element("code", "", text));
    figure.append(caption, content);
    return figure;
}

import type { EngineApi } from "../../api";
import { checkboxWithHint } from "../../shared/controls";
import { element } from "../../shared/dom";
import { ErrorLine } from "../../shared/error-line";

/** The choice to update the images that Backyard downloaded at night. */
export function nightlyUpdates(
    api: Pick<EngineApi, "automaticImageUpdates" | "setAutomaticImageUpdates">,
): HTMLElement {
    const choice = checkboxWithHint(
        "automatic-image-updates",
        "Update these images at night",
        "From 2 o'clock on, while no job is running. A night that your computer slept through is made up for later, and Backyard never wakes it or keeps it awake. Images that need a login to their registry are left out: choose Update for those yourself.",
    );
    const { input } = choice;
    const error = new ErrorLine();
    let isOn = false;

    const save = async () => {
        const wanted = input.checked;
        error.clear();
        try {
            await api.setAutomaticImageUpdates(wanted);
            isOn = wanted;
        } catch (problem) {
            error.show(`Could not save this: ${String(problem)}`);
        }
        input.checked = isOn;
    };
    input.addEventListener("change", () => void save());

    input.disabled = true;
    api.automaticImageUpdates().then(
        (saved) => {
            isOn = saved;
            input.checked = saved;
            input.disabled = false;
        },
        (problem: unknown) => error.show(`Could not read this: ${String(problem)}`),
    );
    const node = element("div", "nightly-updates");
    node.append(choice.node, error.element);
    return node;
}

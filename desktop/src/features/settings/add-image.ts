import type { EngineApi, ImagePull } from "../../api";
import { fromMarkup, required, setText } from "../../shared/dom";
import { showProgress } from "../../shared/image-progress";
import { oneAtATime } from "../../shared/one-at-a-time";
import { additionText, checkText } from "./add-image-texts";

type AddImageApi = Pick<
    EngineApi,
    "addImage" | "cancelImageCheck" | "imagePulls" | "onImageProgress"
>;

/** Asks for the name of an image, and shows how its check goes and ends. */
export function mountAddImage(root: HTMLElement, api: AddImageApi): void {
    root.replaceChildren(layout());
    const form = required(root, "form") as HTMLFormElement;
    const input = required(root, "input") as HTMLInputElement;
    const submit = required(root, "[data-check-image]") as HTMLButtonElement;
    const cancel = required(root, "[data-cancel-check]") as HTMLButtonElement;
    const progress = required(root, "[data-check-progress]");
    const state = required(root, "[data-check-state]");
    const bar = required(root, "progress") as HTMLProgressElement;
    const note = required(root, "[data-add-image-note]");
    let isRunning = false;

    const showRunning = (running: boolean) => {
        isRunning = running;
        // The answer is about this name.
        input.readOnly = running;
        const [shown, hidden] = running ? [cancel, submit] : [submit, cancel];
        const hadFocus = document.activeElement === hidden;
        shown.hidden = false;
        hidden.hidden = true;
        if (hadFocus) shown.focus();
        progress.hidden = !running;
    };
    const showStep = (pull: ImagePull | undefined) => {
        setText(state, checkText(pull));
        if (pull) showProgress(bar, pull.progress, false);
        else bar.removeAttribute("value");
    };
    const refresh = oneAtATime(async () => {
        if (!isRunning) return;
        const { running } = await api.imagePulls();
        showStep(running.find(({ pulledFor }) => pulledFor === "check"));
    });

    const add = async (name: string) => {
        setText(note, "");
        showStep(undefined);
        showRunning(true);
        try {
            const addition = await api.addImage(name);
            if (addition.name === "added") input.value = "";
            setText(note, additionText(name, addition));
        } catch (error) {
            setText(note, `Could not check ${name}: ${String(error)}`);
        }
        showRunning(false);
    };
    form.addEventListener("submit", (event) => {
        event.preventDefault();
        const name = input.value.trim();
        if (name && !isRunning) void add(name);
    });
    cancel.addEventListener("click", () => {
        api.cancelImageCheck().catch((error: unknown) =>
            setText(note, `Could not cancel the check: ${String(error)}`),
        );
    });
    api.onImageProgress(refresh).catch((error: unknown) => setText(note, String(error)));
}

const layout = () =>
    fromMarkup(`
    <form class="add-image-form">
      <label for="add-image">Add your own image</label>
      <p class="hint" id="add-image-hint">Backyard downloads it and tries whether a job can start in it. It has to run as root and have curl and tar.</p>
      <input id="add-image" type="text" spellcheck="false" autocapitalize="off" autocomplete="off" required placeholder="fedora:latest" aria-describedby="add-image-hint" />
      <button class="secondary" type="submit" data-check-image>Check and add</button>
      <button class="secondary" type="button" data-cancel-check hidden>Cancel</button>
    </form>
    <div class="image-check" data-check-progress hidden>
      <span class="hint" data-check-state></span>
      <progress aria-label="Check of the image"></progress>
    </div>
    <p class="hint" role="status" data-add-image-note></p>`);

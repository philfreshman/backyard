/** A page of the window, or a part of one that only works while someone can see it. */
export interface Page {
    /** It came into view, or something else covers it now. */
    setShown(isShown: boolean): void;
}

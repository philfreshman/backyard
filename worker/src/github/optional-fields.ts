import { shortened } from "../text";

/** Longer names are cut: they only inform the user, and must not make a message huge. */
const MAX_DETAIL_LENGTH = 255;

/** These fields only inform the user, so an odd value is left out instead of refused. */
export const detail = (value: unknown): string | undefined =>
    typeof value === "string" && value !== "" ? shortened(value, MAX_DETAIL_LENGTH) : undefined;

/** The time in ms. A year such as 0001 means "none", and the app can't read a negative number. */
export function timestamp(value: unknown): number | undefined {
    const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
    return ms > 0 ? ms : undefined;
}

export function withoutMissing<T extends object>(fields: {
    [K in keyof T]: T[K] | undefined;
}): Partial<T> {
    const present = Object.entries(fields).filter(([, value]) => value !== undefined);
    return Object.fromEntries(present) as Partial<T>;
}

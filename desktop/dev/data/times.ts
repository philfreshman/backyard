export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

const OPENED_AT = Date.now();

/** A time before the page was opened, so that its jobs are never old. */
export const ago = (duration: number): number => OPENED_AT - duration;

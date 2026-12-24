/**
 * The start of a text that is too long. The cut can go through the middle of an emoji, and the app
 * drops a whole message with half a character in it.
 */
export const shortened = (text: string, maxLength: number): string =>
    text.slice(0, maxLength).toWellFormed();

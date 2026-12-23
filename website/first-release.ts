/**
 * Whether a normal release is out. A test version such as v0.1.0-beta.1 doesn't count.
 *
 * The download links lead to the newest normal release, so they give "Not found" until there is one.
 * While this is false, the page says that the first version isn't out yet and has no such links.
 * docs/website.md says when to change it.
 */
export const FIRST_RELEASE_IS_OUT = false;

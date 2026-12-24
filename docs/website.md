# Website

One page that says what Backyard does, who it is for and what runs where, with a download for the
visitor's system. It is in [`website/`](../website) and online at
<https://philfreshman.github.io/backyard/>. Changes go online only when [you start it](#put-it-online).

## What visitors get

| Visitor                   | At the top of the page                                               |
| ------------------------- | -------------------------------------------------------------------- |
| Mac                       | Apple silicon and Intel, because browsers can't tell which one it is |
| Windows                   | The installer, and the warning that Windows shows                    |
| Linux                     | The .deb and the AppImage                                            |
| Windows or Linux on ARM   | That there is no download for it                                     |
| Phone or tablet           | That Backyard runs on a computer                                     |
| Unknown, or no JavaScript | A button that leads to all downloads                                 |

All downloads are further down for everybody. Not every browser tells an ARM processor, so the text next
to the downloads names the right processors too.

The page sets no cookies, and has no tracking and nothing from other sites. A content security policy in
`index.html` makes the browser refuse to load or send anything to other sites if somebody adds that.
GitHub, which hosts the page, [stores the IP addresses of visitors](https://docs.github.com/en/pages/getting-started-with-github-pages/about-github-pages)
for security. The page says so at the bottom; change that sentence if you host it elsewhere.

## After the first release

The download links lead to the newest normal release. Until there is one, they give "Not found", and a
test version such as `v0.1.0-beta.1` doesn't change that. So the page says that the first version isn't
out yet, and has no download links.

Once the first normal release, such as `v0.1.0`, is on
[GitHub Releases](https://github.com/philfreshman/backyard/releases):

1. Make sure that the worker was deployed from the current `main`. The page says that the app works out the
   change to a workflow file and suggests a first one, and with an older worker the app can do less.
2. Take the Windows and Linux downloads off the page, unless
   [releases have them again](releasing-app.md#windows-and-linux-are-on-hold). Otherwise
   step 4 stops at the first link without a file. The website's test expects all five files and reads
   their names from `release.yml`, so change it and the comment with the names there as well.
3. Set `FIRST_RELEASE_IS_OUT` to `true` in [`website/first-release.ts`](../website/first-release.ts), and
   bring all this to `main` [without a release](releasing-app.md#change-main-between-releases).
4. [Publish the page](#put-it-online) again. That stops if one of the download links doesn't work.

This is needed only once. The links have no version in them, so later releases need no change here.

## Put it online

[`website.yml`](../.github/workflows/website.yml) publishes the page on GitHub Pages. It never runs by
itself. The page can go online before the first release or after it.

Once, in the repository on GitHub: **Settings › Pages › Build and deployment › Source: GitHub Actions**.
Also look at **Settings › Environments › github-pages** after the first time: only `main` should be allowed
to deploy.

Then, each time the page should change:

1. The page is published from `main`, so a change is there after the next release, or
   [sooner if it can't wait](releasing-app.md#change-main-between-releases). Open **Actions › Website › Run
   workflow**, choose the branch `main` and start it. Or run `gh workflow run website.yml --ref main`. GitHub
   suggests `development`, but a run there publishes nothing.
2. When it is done, the run shows the address. Without a domain of your own it is
   `https://philfreshman.github.io/backyard/`.

The first time, also put the address into **About › Website** on the repository's main page.

The page works at any address, so a domain needs no change in the code: enter it under
**Settings › Pages › Custom domain**.

To publish every change on `main` by itself, add this to `on:` in `website.yml`:

```yaml
push:
  branches: [main]
  paths: [website/**, desktop/src-tauri/icons/icon.svg]
```

## For developers

```sh
pnpm --filter @backyard-ci/website dev       # shows the page; reload it after a change
pnpm build:website                           # writes website/dist
pnpm --filter @backyard-ci/website preview   # shows what was built
```

- [`index.html`](../website/index.html) has all the text. Parts between `<!-- before-release -->` or
  `<!-- after-release -->` and the same with a slash are only there at that time.
- [`visitor-system.ts`](../website/src/visitor-system.ts) works out the visitor's system, and
  [`fitting-download.ts`](../website/src/fitting-download.ts) copies the downloads for it to the top.
- The tests compare the download links with the files that `release.yml` names, also those that are
  on hold and not published, and check that the linked docs and headings exist.

When the systems, the file names or the warning from Windows change, change the page together with
[getting started](getting-started.md) and [installing the app](installing.md).

The two pictures in `website/src/images` show the app's real dashboard (`desktop/src`) with made-up
repositories, in a window of 960 × 680 at double size. The narrow one, for phones, is a part of the other.
Never use a picture with real repository names. `cwebp -lossless -z 9` keeps them below 50 KB.

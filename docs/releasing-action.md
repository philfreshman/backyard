# Releasing the action

The action is developed in [`action/`](../action), but published from
[philfreshman/backyard-ci](https://github.com/philfreshman/backyard-ci), because the GitHub
Marketplace only lists an action whose `action.yml` is at the root of its repository.

That repository holds only copies. Change the files here, never there.

1. Build and test here on `development`, and merge that to `main`:

   ```sh
   pnpm build:action
   pnpm --filter @backyard-ci/pick-runner test
   ```

2. Copy `action.yml`, `README.md`, `LICENSE` and `dist/` from `action/` to the root of a
   `backyard-ci` checkout, then commit and push.
3. In `backyard-ci`, draft a release with a new version tag such as `v1.0.1`, tick **Publish this
   Action to the GitHub Marketplace** and publish it.
4. Move the `v1` tag to the new release, so `philfreshman/backyard-ci@v1` picks it up:

   ```sh
   git fetch --tags
   git tag -f v1 v1.0.1
   git push -f origin v1
   ```

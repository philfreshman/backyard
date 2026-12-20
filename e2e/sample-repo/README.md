# backyard-test

Sample repository for the backyard-ci end-to-end test. Copy this folder's contents to the root
of a new repository and follow the
[end-to-end test guide](https://github.com/philfreshman/backyard/blob/main/docs/e2e.md).

- `ci.yml`: the opt-in workflow (`pick` + one job on `needs.pick.outputs.runner`).
- `benchmark.yml`: the same build on your device and on `ubuntu-latest`, for the cache speed-up.
- `forced-label.yml`: a workflow that asks for a backyard runner without `pick`. It must be
  cancelled.

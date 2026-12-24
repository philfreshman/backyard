#!/usr/bin/env bash
# Puts actionlint on the PATH of the next steps. CI needs it in two jobs, and compiling it takes 10 seconds
# each time. For Linux x64 only, which those jobs run on.
# For a new version, take the checksum from actionlint_<version>_checksums.txt in its release.
set -euo pipefail

readonly VERSION=1.7.12
readonly CHECKSUM=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
readonly ADDRESS="https://github.com/rhysd/actionlint/releases/download/v$VERSION/actionlint_${VERSION}_linux_amd64.tar.gz"
readonly FOLDER="$RUNNER_TEMP/actionlint"

mkdir -p "$FOLDER"
curl --fail --silent --show-error --location --retry 3 --output "$FOLDER/actionlint.tar.gz" "$ADDRESS"
sha256sum --check --quiet <<<"$CHECKSUM  $FOLDER/actionlint.tar.gz"
tar -xzf "$FOLDER/actionlint.tar.gz" -C "$FOLDER" actionlint
echo "$FOLDER" >> "$GITHUB_PATH"

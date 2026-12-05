#!/usr/bin/env sh
# Install this plugin into the DSH web profile from the current checkout.
set -eu
cd "$(dirname "$0")/.."

if ! command -v dsh >/dev/null 2>&1; then
  echo "dsh not found in PATH."
  echo "Open DSH and add this folder as a local plugin:"
  echo "  $(pwd)"
  exit 1
fi

exec dsh plugin --profile web add "$(pwd)"

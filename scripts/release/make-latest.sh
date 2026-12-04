#!/usr/bin/env bash
# Usage: make-latest.sh <tag> <current-latest-tag-or-empty>
#
# Prints true if the GitHub release tagged <tag> should become the repo's latest release,
# false if not. The CLI's README downloads its binaries from /releases/latest/download/…,
# so the latest release is always the newest CLI release:
#   - an MCP release (mcp-v*) never is, whatever its version;
#   - a CLI release (cli-v*) is, unless the current latest is a CLI release with a newer
#     version (what follows the tag's last "v", compared by sort -V).
# Any other tag is refused (exit 1). .github/workflows/release.yml runs it.
set -euo pipefail

tag=${1-}
latest=${2-}

case "$tag" in
  mcp-v*)
    echo false
    ;;
  cli-v*)
    if [[ "$latest" != cli-v* ]]; then
      echo true
    else
      newest=$(printf '%s\n' "${latest##*v}" "${tag##*v}" | sort -V | tail -n 1)
      if [ "$newest" = "${tag##*v}" ]; then echo true; else echo false; fi
    fi
    ;;
  *)
    echo "make-latest.sh: '$tag' is neither a cli-v nor an mcp-v tag" >&2
    exit 1
    ;;
esac

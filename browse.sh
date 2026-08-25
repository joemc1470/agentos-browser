#!/usr/bin/env bash
# Quick wrapper: browse.sh <url> [--query "..."] [--budget N]
# Usage: ~/workspace/agentos-browser/browse.sh "https://example.com" --budget 2000
cd "$(dirname "$0")"
exec bun src/cli.ts fetch "$@" --force-playwright --no-cache --verbose

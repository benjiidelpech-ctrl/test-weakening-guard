#!/usr/bin/env bash
# Fast local check: runs every test, returns its exit code.
cd "$(dirname "$0")" || exit 2
node --test test/

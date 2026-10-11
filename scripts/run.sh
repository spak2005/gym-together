#!/usr/bin/env bash
# Starts Gym Together from the project directory, loading the private env
# file runtime/gym-together.env when present. Intended for a supervisor.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -f runtime/gym-together.env ]]; then
  set -a
  # shellcheck disable=SC1091
  . runtime/gym-together.env
  set +a
fi
exec node server/index.js

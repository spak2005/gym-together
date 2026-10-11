#!/usr/bin/env bash
# Starts Gym Together from the project directory, loading the private env
# file (default runtime/gym-together.env, override with GT_ENV_FILE) when
# present. The file is sourced by bash, so values with spaces must be quoted.
# Intended for a supervisor.
set -euo pipefail
cd "$(dirname "$0")/.."
env_file="${GT_ENV_FILE:-runtime/gym-together.env}"
if [[ -f "$env_file" ]]; then
  set -a
  # shellcheck disable=SC1090
  . "$env_file"
  set +a
fi
exec node server/index.js

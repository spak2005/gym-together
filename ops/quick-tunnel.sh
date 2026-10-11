#!/usr/bin/env bash
# REVIEW-ONLY public HTTPS for the loopback backend via a Cloudflare quick
# tunnel (no account, no credentials, nothing secret in this file).
# The trycloudflare.com URL CHANGES every time this restarts, so it is not
# stable hosting: after a restart, rebuild the Vercel bundle with the new URL
#   GT_BACKEND_ORIGIN=$(cat runtime/quick-tunnel-url) node scripts/build-vercel.js
# and redeploy. The current URL is written to runtime/quick-tunnel-url (0600).
#
#   GT_CLOUDFLARED=/path/to/cloudflared ops/quick-tunnel.sh
set -euo pipefail
cd "$(dirname "$0")/.."
bin="${GT_CLOUDFLARED:?set GT_CLOUDFLARED to a verified cloudflared binary}"
port="${GT_PORT:-3017}"
url_file=runtime/quick-tunnel-url
umask 077
rm -f "$url_file"
"$bin" tunnel --no-autoupdate --url "http://127.0.0.1:${port}" 2>&1 | while IFS= read -r line; do
  printf '%s\n' "$line"
  if [[ ! -s "$url_file" && "$line" =~ (https://[a-z0-9-]+\.trycloudflare\.com) ]]; then
    printf '%s\n' "${BASH_REMATCH[1]}" > "$url_file"
    printf '[quick-tunnel] review URL: %s (temporary; changes on restart)\n' "${BASH_REMATCH[1]}"
  fi
done

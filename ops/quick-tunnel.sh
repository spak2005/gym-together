#!/usr/bin/env bash
# REVIEW-ONLY public HTTPS for the loopback backend via a Cloudflare quick
# tunnel (no account, no credentials, nothing secret in this file).
# Meant to run under the gym-together-tunnel user unit
# (ops/gym-together-tunnel.service.example), so it no longer depends on the
# lifetime of whatever shell started it.
#
# LIMITATION: the trycloudflare.com hostname CHANGES every time cloudflared
# really restarts (crash, reboot, unit restart). This is not stable hosting.
# After a change the front end must point at the new URL again (Vercel
# routing or a rebuilt bundle). The current URL is written to
# runtime/quick-tunnel-url (mode 600) and logged to the journal.
#
#   GT_CLOUDFLARED=/path/to/cloudflared [GT_CLOUDFLARED_SHA256=<hex>] ops/quick-tunnel.sh
set -euo pipefail
cd "$(dirname "$0")/.."
bin="${GT_CLOUDFLARED:?set GT_CLOUDFLARED to a verified cloudflared binary}"
port="${GT_PORT:-3017}"
url_file="${GT_TUNNEL_URL_FILE:-runtime/quick-tunnel-url}"
umask 077

# Refuse a binary that does not match the recorded release digest.
if [[ -n "${GT_CLOUDFLARED_SHA256:-}" ]]; then
  actual="$(sha256sum "$bin" | cut -d' ' -f1)"
  if [[ "$actual" != "$GT_CLOUDFLARED_SHA256" ]]; then
    echo "[quick-tunnel] refusing: $bin sha256 $actual does not match the recorded digest" >&2
    exit 1
  fi
fi

rm -f "$url_file"
# Only the loopback app is exposed; cloudflared's own metrics stay on loopback.
"$bin" tunnel --no-autoupdate --metrics 127.0.0.1:0 --url "http://127.0.0.1:${port}" 2>&1 | while IFS= read -r line; do
  printf '%s\n' "$line"
  if [[ ! -s "$url_file" && "$line" =~ (https://[a-z0-9-]+\.trycloudflare\.com) ]]; then
    tmp="${url_file}.tmp"
    printf '%s\n' "${BASH_REMATCH[1]}" > "$tmp"
    mv -f "$tmp" "$url_file"
    printf '[quick-tunnel] tunnel URL: %s (temporary; changes when cloudflared restarts)\n' "${BASH_REMATCH[1]}"
  fi
done

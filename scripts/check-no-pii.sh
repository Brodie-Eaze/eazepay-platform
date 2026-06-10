#!/usr/bin/env bash
#
# check-no-pii.sh — CI guard against real-PII regression in the
# partner portal.
#
# The partner portal ships with synthetic/demo data only. This script
# fails the build if any *real* identifier sneaks back in:
#
#   1. Real email domains:  @amalafinance.com.au, @medfirst.com,
#      @tradeforce.com
#   2. Real public IPs: any routable IPv4 that is NOT in a private
#      (RFC 1918), loopback, or documentation (RFC 5737) range.
#      Known-bad offenders 64.207.4.12 and 108.171.130.45 are always
#      checked explicitly.
#
# Exits 0 when clean, 1 with the offending lines when not.
#
# Usage:  ./scripts/check-no-pii.sh   (from repo root or anywhere)

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="$REPO_ROOT/apps/partner-portal"

if [ ! -d "$TARGET" ]; then
  echo "ERROR: target directory not found: $TARGET" >&2
  exit 2
fi

# Shared grep options: recursive, line numbers, skip build output,
# deps, and test files (test fixtures may use placeholder addresses).
GREP_OPTS=(
  -r -n -I
  --exclude-dir=node_modules
  --exclude-dir=.next
  --exclude-dir=dist
  --exclude-dir=.turbo
  --exclude-dir=coverage
  --exclude='*.spec.*'
  --exclude='*.test.*'
)

FAILED=0
VIOLATIONS=""

record() { # $1 = label, $2 = matches
  FAILED=1
  VIOLATIONS+=$'\n'"── $1 ──"$'\n'"$2"$'\n'
}

# ── 1. Real email domains ──────────────────────────────────────────
EMAIL_PATTERN='@(amalafinance\.com\.au|medfirst\.com|tradeforce\.com)'
matches="$(grep -E "${GREP_OPTS[@]}" "$EMAIL_PATTERN" "$TARGET" 2>/dev/null || true)"
if [ -n "$matches" ]; then
  record "Real email domain detected" "$matches"
fi

# ── 2. Known-bad public IPs (always explicit) ──────────────────────
KNOWN_BAD_IPS='(64\.207\.4\.12|108\.171\.130\.45)'
matches="$(grep -E "${GREP_OPTS[@]}" "$KNOWN_BAD_IPS" "$TARGET" 2>/dev/null || true)"
if [ -n "$matches" ]; then
  record "Known-bad public IP detected" "$matches"
fi

# ── 3. Generic routable-IP sweep ───────────────────────────────────
# Find every IPv4-looking token, then drop anything in an allowed
# range: 10/8, 192.168/16, 172.16/12, 127/8, 0.0.0.0, 255.255.255.255,
# and the RFC 5737 documentation blocks (192.0.2/24, 198.51.100/24,
# 203.0.113/24). Also drop obvious version strings (x.y.z.w where any
# octet > 255 already fails the regex's word boundaries — filtered in
# the awk validity check).
IP_REGEX='\b([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\b'
matches="$(grep -E "${GREP_OPTS[@]}" -o "$IP_REGEX" "$TARGET" 2>/dev/null \
  | awk -F'[:.]' '
    {
      # grep -o -n output: file:line:o1.o2.o3.o4 → last 4 fields are octets
      n = NF
      o1 = $(n-3); o2 = $(n-2); o3 = $(n-1); o4 = $n
      # Must be a valid IPv4 (octets 0-255)
      if (o1 > 255 || o2 > 255 || o3 > 255 || o4 > 255) next
      # Allowed: private / loopback / unspecified / broadcast
      if (o1 == 10) next                                  # 10.0.0.0/8
      if (o1 == 127) next                                 # 127.0.0.0/8
      if (o1 == 0) next                                   # 0.x (also catches 0.0.0.0 + version-ish 0.1.2.3)
      if (o1 == 192 && o2 == 168) next                    # 192.168.0.0/16
      if (o1 == 172 && o2 >= 16 && o2 <= 31) next         # 172.16.0.0/12
      if (o1 == 192 && o2 == 0 && o3 == 2) next           # 192.0.2.0/24 (TEST-NET-1)
      if (o1 == 198 && o2 == 51 && o3 == 100) next        # 198.51.100.0/24 (TEST-NET-2)
      if (o1 == 203 && o2 == 0 && o3 == 113) next         # 203.0.113.0/24 (TEST-NET-3)
      if (o1 == 255 && o2 == 255 && o3 == 255 && o4 == 255) next
      # Heuristic: leading octets 1-9 are almost always semver/version
      # strings in a frontend repo (e.g. 1.2.3.4 build tags); real
      # routable first octets of concern start higher. Keep 8.8.8.8
      # style (octet repeats) and anything >= 11.
      if (o1 < 11 && o1 != 8 && o1 != 9) next
      print $0
    }' || true)"
if [ -n "$matches" ]; then
  record "Routable public IP detected" "$matches"
fi

# ── Verdict ────────────────────────────────────────────────────────
if [ "$FAILED" -ne 0 ]; then
  echo "✗ PII regression check FAILED for apps/partner-portal" >&2
  echo "$VIOLATIONS" >&2
  echo "Remove or replace the above with synthetic values" >&2
  echo "(use example.com emails and RFC 5737 IPs like 203.0.113.x)." >&2
  exit 1
fi

echo "✓ No real PII detected in partner-portal"
exit 0

#!/usr/bin/env bash
#
# provision-census-bisg.sh (ADR-0043)
#
# Fetches the PUBLIC-DOMAIN U.S. Census reference tables the fair-lending monitor
# needs for production BISG (`bisg_full`), and normalises them into the two CSVs
# the loader (`services/orchestration/src/decision/census-reference-loader.ts`)
# reads:
#
#   $CENSUS_SURNAME_PATH     columns: name,pctwhite,pctblack,pcthispanic,pctapi,pctaian,pct2prace
#   $CENSUS_GEO_PATH         columns: geokey,white,black,hispanic,asian,aian,multiple
#   $ZIP_ZCTA_CROSSWALK_PATH columns: zip,zcta
#
# These files are LARGE (~150k surname rows, ~40k crosswalk rows) and are NEVER
# committed to git (see .gitignore /data/census-bisg/). They carry NO PII — they
# are population aggregates + a geographic key map published as public-domain works.
#
# Sources (verify current URLs before a real run — Census reorganises paths):
#   • 2010 Census Surname List ("Names_2010Census"):
#       https://www.census.gov/topics/population/genealogy/data/2010_surnames.html
#       (download "Names_2010Census.csv" — already carries the pct* columns)
#   • Tract / ZCTA race & ethnicity demographics (ACS 5-year, table B03002):
#       https://data.census.gov/  (B03002; export per-tract or per-ZCTA)
#   • ZIP → ZCTA crosswalk (public domain). The consumer address carries a USPS
#     5-digit ZIP, but the geo demographics above are keyed by ZCTA — they are
#     DIFFERENT key spaces, so a raw ZIP misses the reference and silently drops
#     the BISG geographic prior (ADR-0043). Provision a crosswalk to bridge them:
#       - Census ZIP-Code-to-ZCTA relationship file:
#           https://www.census.gov/geographies/reference-files/time-series/geo/relationship-files.html
#       - or the HUD USPS ZIP↔ZCTA crosswalk:
#           https://www.huduser.gov/portal/datasets/usps_crosswalk.html
#     Map its columns down to exactly two: `zip` (5-digit) and `zcta`. Where a ZIP
#     maps to multiple ZCTAs, pick the dominant (highest residential-ratio) row —
#     one ZCTA per ZIP. PO-box / point / military ZIPs have no ZCTA; omit them
#     (they correctly become geo-prior misses + count against the geo-match gauge).
#
# Usage:
#   CENSUS_SURNAME_PATH=./data/census-bisg/surnames.csv \
#   CENSUS_GEO_PATH=./data/census-bisg/geo.csv \
#   ZIP_ZCTA_CROSSWALK_PATH=./data/census-bisg/zip-zcta.csv \
#   scripts/provision-census-bisg.sh
#
# Then set the same THREE env vars on the apps/api process and restart — the
# monitor flips from `state_only` to `bisg_full` and the sealed-path resolver maps
# ZIP → ZCTA so the geo key matches the reference (ADR-0043). If you set the two
# CENSUS_* paths but NOT ZIP_ZCTA_CROSSWALK_PATH, the resolver still runs but emits
# a loud `geo_match_rate` alert (the raw ZIP misses the ZCTA reference) — never a
# silent degradation.
#
set -euo pipefail

: "${CENSUS_SURNAME_PATH:?set CENSUS_SURNAME_PATH to the target surname CSV path}"
: "${CENSUS_GEO_PATH:?set CENSUS_GEO_PATH to the target geo CSV path}"
ZIP_ZCTA_CROSSWALK_PATH="${ZIP_ZCTA_CROSSWALK_PATH:-}"

SURNAME_SRC_URL="${CENSUS_SURNAME_SRC_URL:-https://www2.census.gov/topics/genealogy/2010surnames/names.zip}"

mkdir -p "$(dirname "$CENSUS_SURNAME_PATH")" "$(dirname "$CENSUS_GEO_PATH")"

echo "[provision-census-bisg] target surname file:   $CENSUS_SURNAME_PATH"
echo "[provision-census-bisg] target geo file:       $CENSUS_GEO_PATH"
if [ -n "$ZIP_ZCTA_CROSSWALK_PATH" ]; then
  mkdir -p "$(dirname "$ZIP_ZCTA_CROSSWALK_PATH")"
  echo "[provision-census-bisg] target crosswalk file: $ZIP_ZCTA_CROSSWALK_PATH"
else
  echo "[provision-census-bisg] ZIP_ZCTA_CROSSWALK_PATH unset — resolver will pass raw ZIPs"
  echo "                        and emit a geo_match_rate alert (ADR-0043). Set it to fix."
fi
echo
echo "This script is a documented SCAFFOLD: the Census distributes the surname"
echo "list as a zip and the tract/ZCTA demographics via data.census.gov exports,"
echo "both of which change layout periodically. Download the current files from"
echo "the URLs in this script's header, then ensure the columns match the loader"
echo "contract above (rename/re-order with your tool of choice)."
echo
echo "Surname list source (override with CENSUS_SURNAME_SRC_URL):"
echo "  $SURNAME_SRC_URL"
echo
echo "After provisioning, verify the load before trusting bisg_full:"
echo "  - the loader THROWS on a 0-surname-row read (a wrong path),"
echo "  - CensusProxyReferenceData.size() should report ~150k surnames + your geo count."

# Intentionally does NOT auto-download in CI: the file layout is unstable and a
# silent partial download would degrade BISG without a signal. Operators run the
# documented fetch + column-map step deliberately, once, per environment.

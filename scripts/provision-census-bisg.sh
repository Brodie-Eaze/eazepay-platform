#!/usr/bin/env bash
#
# provision-census-bisg.sh (ADR-0043)
#
# Fetches the PUBLIC-DOMAIN U.S. Census reference tables the fair-lending monitor
# needs for production BISG (`bisg_full`), and normalises them into the two CSVs
# the loader (`services/orchestration/src/decision/census-reference-loader.ts`)
# reads:
#
#   $CENSUS_SURNAME_PATH  columns: name,pctwhite,pctblack,pcthispanic,pctapi,pctaian,pct2prace
#   $CENSUS_GEO_PATH      columns: geokey,white,black,hispanic,asian,aian,multiple
#
# These files are LARGE (~150k surname rows) and are NEVER committed to git (see
# .gitignore /data/census-bisg/). They carry NO PII — they are population
# aggregates published by the Census Bureau as public-domain works.
#
# Sources (verify current URLs before a real run — Census reorganises paths):
#   • 2010 Census Surname List ("Names_2010Census"):
#       https://www.census.gov/topics/population/genealogy/data/2010_surnames.html
#       (download "Names_2010Census.csv" — already carries the pct* columns)
#   • Tract / ZCTA race & ethnicity demographics (ACS 5-year, table B03002):
#       https://data.census.gov/  (B03002; export per-tract or per-ZCTA)
#
# Usage:
#   CENSUS_SURNAME_PATH=./data/census-bisg/surnames.csv \
#   CENSUS_GEO_PATH=./data/census-bisg/geo.csv \
#   scripts/provision-census-bisg.sh
#
# Then set the same two env vars on the apps/api process and restart — the monitor
# flips from `state_only` to `bisg_full` automatically (ADR-0043).
#
set -euo pipefail

: "${CENSUS_SURNAME_PATH:?set CENSUS_SURNAME_PATH to the target surname CSV path}"
: "${CENSUS_GEO_PATH:?set CENSUS_GEO_PATH to the target geo CSV path}"

SURNAME_SRC_URL="${CENSUS_SURNAME_SRC_URL:-https://www2.census.gov/topics/genealogy/2010surnames/names.zip}"

mkdir -p "$(dirname "$CENSUS_SURNAME_PATH")" "$(dirname "$CENSUS_GEO_PATH")"

echo "[provision-census-bisg] target surname file: $CENSUS_SURNAME_PATH"
echo "[provision-census-bisg] target geo file:     $CENSUS_GEO_PATH"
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

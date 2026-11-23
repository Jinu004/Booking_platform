#!/bin/bash
# =====================================================================================================================
# receptionai-backup.sh - nightly, self-checking backup of the ReceptionAI database. Run as root from cron.
#
# WHAT IT DOES
#   1. Dumps the database (pg_dump -Fc, as the postgres user) into a temporary file named <db>_<date>.dump.partial.
#   2. Checks that dump: it is big enough, it is not much smaller than the last good dump, its table of contents has
#      enough entries, and the whole file can be read from the first to the last byte (a cut-off file fails here).
#   3. Only when every check passes, gives the file its real name <db>_<date>.dump. So a file with the real name is
#      always a checked file. A dump that fails is renamed <db>_<date>.dump.failed-<time> and kept for a look.
#   4. Uploads the dump to the Google Cloud Storage bucket, then reads the size and MD5 stored in the bucket and
#      compares them with the local file. One retry if the upload or the comparison fails.
#   5. Only after the upload is verified: deletes local dumps older than RETENTION_DAYS (never the 3 newest good ones)
#      and old .partial / .failed files. It never deletes anything in the bucket.
#
# IF ANYTHING GOES WRONG
#   The step and the reason are logged (RESULT=FAIL), nothing unchecked is ever uploaded, nothing is deleted, the
#   "fail" ping is sent (see below) and the script exits with a non-zero code.
#
# LOG
#   One line per step in LOG_FILE, for example:  2026-11-23T21:00:03Z STEP=dump RESULT=ok DETAIL=...
#   RESULT is ok, WARN, skipped or FAIL. No database content, no keys and no ping address are ever written.
#
# DEAD-MAN'S-SWITCH PING (optional)
#   If the file HEALTHCHECK_URL_FILE exists, it must contain only one URL (for example from healthchecks.io), readable
#   by root only. The script calls  URL/start  when it begins, URL  on full success and  URL/fail  on any failure.
#   The monitoring service then emails the owner when a ping is missing, which also catches a server that is down or a
#   cron job that never ran. Without the file the backup still runs and a WARN line is logged. A failed ping only
#   logs a WARN; it never changes the result of the backup.
#
# OPTIONS
#   --dry-run   dump and check into a temporary folder under /tmp, then delete it. No upload, no retention, no pings,
#               nothing written to BACKUP_DIR or LOG_FILE. The log lines are printed on the terminal.
#
# SETTINGS (each can be overridden with an environment variable of the same name)
#   DB_NAME              bookingplatform
#   BACKUP_DIR           /var/backups/receptionai
#   LOG_FILE             /var/log/receptionai-backup.log
#   BUCKET               gs://receptionai-db-backups-prod
#   LOCK_FILE            /var/lock/receptionai-backup.lock   (only one run at a time; a second run exits at once)
#   HEALTHCHECK_URL_FILE /root/.receptionai-healthcheck-url
#   RETENTION_DAYS       14      local dumps older than this are deleted (after a verified upload)
#   MIN_BYTES            50000   a dump smaller than this is rejected
#   MIN_RATIO_PERCENT    50      a dump smaller than this percent of the newest good dump is rejected
#   MIN_TOC_ENTRIES      100     a dump listing fewer entries than this is rejected
#   KEEP_MIN_DUMPS       3       the newest good dumps that are never deleted
#   DUMP_TIMEOUT_SEC     1800    pg_dump is stopped after this long
#   RETRY_SLEEP_SEC      30      pause before the one upload retry
#   GCLOUD               /snap/bin/gcloud
#
# TESTING ONLY
#   DUMP_CMD_OVERRIDE=/path/to/file  makes the script copy that file instead of running pg_dump and then run the real
#   checks and the real rename on it. In that mode the upload, the retention step and the pings are skipped
#   automatically (the log says so). Do not set it in cron.
# =====================================================================================================================

umask 077
set -u
set -o pipefail
shopt -s nullglob
PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin"
export PATH

DB_NAME="${DB_NAME:-bookingplatform}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/receptionai}"
LOG_FILE="${LOG_FILE:-/var/log/receptionai-backup.log}"
BUCKET="${BUCKET:-gs://receptionai-db-backups-prod}"
LOCK_FILE="${LOCK_FILE:-/var/lock/receptionai-backup.lock}"
HEALTHCHECK_URL_FILE="${HEALTHCHECK_URL_FILE:-/root/.receptionai-healthcheck-url}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
MIN_BYTES="${MIN_BYTES:-50000}"
MIN_RATIO_PERCENT="${MIN_RATIO_PERCENT:-50}"
MIN_TOC_ENTRIES="${MIN_TOC_ENTRIES:-100}"
KEEP_MIN_DUMPS="${KEEP_MIN_DUMPS:-3}"
DUMP_TIMEOUT_SEC="${DUMP_TIMEOUT_SEC:-1800}"
RETRY_SLEEP_SEC="${RETRY_SLEEP_SEC:-30}"
GCLOUD="${GCLOUD:-/snap/bin/gcloud}"

# State of the run
DRY_RUN=0
TEST_MODE=0
MODE="real"
FINISHED=0      # set once the run has completed successfully
REPORTED=0      # set once a failure (or a skipped run) has been logged on purpose
HC_URL=""       # the ping address: never printed, never logged
ERRFILE=""      # scratch file for the error output of the tools we call
WORK_DIR=""     # where the .partial file lives (BACKUP_DIR, or a temporary folder in --dry-run)
REF_DIR=""      # where the "newest good dump" is looked for (always BACKUP_DIR)
DAY=""
TS=""
NAME=""
FINAL=""
PARTIAL=""
VREASON=""      # why the last validation failed
VDETAIL=""      # what the last validation measured
UP_REASON=""    # why the last upload or verification failed
OFFSITE_MD5=""  # MD5 (base64) of the verified object in the bucket

# ---------------------------------------------------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------------------------------------------------

usage() {
  echo "Usage: receptionai-backup.sh [--dry-run]"
  echo "Nightly self-checking backup of the ReceptionAI database. See the comments at the top of this file."
}

now_utc() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# One line of plain text: no line breaks, web addresses replaced, at most 220 characters
clean_text() {
  printf '%s' "$*" | tr '\r\n\t' '   ' | sed -E 's#https?://[^ ]*#<url>#g; s/ +/ /g' | cut -c1-220
}

# log STEP RESULT DETAIL...   (one line per step; with --dry-run the line goes to the terminal only)
log() {
  local step="$1" result="$2"
  shift 2
  local line
  line="$(now_utc) STEP=${step} RESULT=${result} DETAIL=$(clean_text "$*")"
  if [ "$DRY_RUN" = 1 ]; then
    printf '%s\n' "$line"
    return 0
  fi
  if ! printf '%s\n' "$line" >> "$LOG_FILE" 2>/dev/null; then
    printf '%s\n' "$line" >&2
  elif [ -t 1 ]; then
    printf '%s\n' "$line"
  fi
  return 0
}

# fail STEP REASON...   logs the failure, sends the fail ping and stops the script (never uploads, never deletes)
fail() {
  local step="$1"
  shift
  log "$step" FAIL "$*"
  REPORTED=1
  ping_hc /fail
  exit 1
}

file_size() { stat -c %s -- "$1" 2>/dev/null || echo 0; }

# First line of the error output of the last tool, for the log
err_text() { head -c 300 "$ERRFILE" 2>/dev/null | tr '\n' ' '; }

on_exit() {
  local rc=$?
  if [ "$FINISHED" != 1 ] && [ "$REPORTED" != 1 ]; then
    log abort FAIL "the script stopped unexpectedly (exit code ${rc})"
    ping_hc /fail
  fi
  if [ -n "$ERRFILE" ]; then rm -f -- "$ERRFILE"; fi
  if [ "$DRY_RUN" = 1 ] && [[ "$WORK_DIR" == /tmp/receptionai-backup.* ]]; then rm -rf -- "$WORK_DIR"; fi
}

# ---------------------------------------------------------------------------------------------------------------------
# Dead-man's-switch pings. The address is read from a root-only file and is never printed or logged: it is passed to curl
# through its config input (not the command line) and both stdout and stderr of curl go to /dev/null.
# ---------------------------------------------------------------------------------------------------------------------

load_hc_url() {
  HC_URL=""
  if [ ! -s "$HEALTHCHECK_URL_FILE" ]; then
    log ping WARN "no healthcheck URL file (or it is empty): dead-man's-switch pings are off"
    return 0
  fi
  local url re
  url="$(head -n 1 "$HEALTHCHECK_URL_FILE" 2>/dev/null | tr -d '[:space:]')"
  re='^https?://[A-Za-z0-9._~:/?#@!$&()*+,;=%-]+$'
  if [[ "$url" =~ $re ]]; then
    HC_URL="$url"
  else
    log ping WARN "the healthcheck URL file has an unusable value: pings are off"
  fi
  return 0
}

# ping_hc SUFFIX   SUFFIX is "" (success), "/start" or "/fail". Never changes the exit code of the script.
ping_hc() {
  [ -n "$HC_URL" ] || return 0
  local rc
  printf 'url = "%s%s"\n' "$HC_URL" "$1" | curl -fsS -m 10 --retry 3 -o /dev/null -K - >/dev/null 2>&1
  rc=${PIPESTATUS[1]}
  if [ "$rc" -eq 0 ]; then
    log ping ok "ping ${1:-success} sent"
  else
    log ping WARN "ping ${1:-success} failed, curl exit code ${rc}"
  fi
  return 0
}

# ---------------------------------------------------------------------------------------------------------------------
# Dump validation
# ---------------------------------------------------------------------------------------------------------------------

# Path of the newest dump in REF_DIR that is at least MIN_BYTES big (older dumps by the previous cron line count too)
newest_valid_dump() {
  local files=( "$REF_DIR"/"${DB_NAME}"_20[0-9][0-9]-[0-9][0-9]-[0-9][0-9].dump )
  local i
  for (( i=${#files[@]}-1; i>=0; i-- )); do
    if [ "$(file_size "${files[$i]}")" -ge "$MIN_BYTES" ]; then
      printf '%s\n' "${files[$i]}"
      return 0
    fi
  done
  return 1
}

# validate_dump FILE   returns 0 and sets VDETAIL when the file is good; returns 1 and sets VREASON when it is not
validate_dump() {
  local f="$1" size ref refsize ratio="n/a" toc_out toc rc
  size="$(file_size "$f")"
  if [ "$size" -lt "$MIN_BYTES" ]; then
    VREASON="the dump is only ${size} bytes, below MIN_BYTES ${MIN_BYTES}"
    return 1
  fi

  ref="$(newest_valid_dump)"
  refsize="none"
  if [ -n "$ref" ]; then
    refsize="$(file_size "$ref")"
    if [ "$refsize" -gt 0 ]; then
      ratio="$(( size * 100 / refsize ))%"
      if [ $(( size * 100 )) -lt $(( refsize * MIN_RATIO_PERCENT )) ]; then
        VREASON="the dump is ${size} bytes, under ${MIN_RATIO_PERCENT}% of the newest good dump ($(basename "$ref"), ${refsize} bytes)"
        return 1
      fi
    fi
  fi

  toc_out="$(pg_restore --list "$f" 2>"$ERRFILE")"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    VREASON="pg_restore --list failed (exit code ${rc}): $(err_text)"
    return 1
  fi
  toc="$(printf '%s\n' "$toc_out" | grep -c -v '^;' || true)"
  if [ "$toc" -lt "$MIN_TOC_ENTRIES" ]; then
    VREASON="the dump lists only ${toc} entries, below MIN_TOC_ENTRIES ${MIN_TOC_ENTRIES}"
    return 1
  fi

  # Read the whole archive (every table's data) and throw the output away: a cut-off or damaged file fails here
  pg_restore -f /dev/null "$f" 2>"$ERRFILE"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    VREASON="the dump cannot be read to the end (pg_restore exit code ${rc}): $(err_text)"
    return 1
  fi

  VDETAIL="size=${size} previous_good=${refsize} ratio=${ratio} toc_entries=${toc} read_through=ok"
  return 0
}

# ---------------------------------------------------------------------------------------------------------------------
# Upload and verification
# ---------------------------------------------------------------------------------------------------------------------

# local_md5 FILE   prints the MD5 as base64 (the form the bucket stores)
local_md5() { openssl md5 -binary -- "$1" 2>/dev/null | base64; }

# object_stats OBJECT_URL   prints "<size> <md5>" as stored in the bucket (read-only; works with an object-level account)
object_stats() {
  local out
  out="$("$GCLOUD" storage objects describe "$1" --format='value(size,md5_hash)' 2>"$ERRFILE")" || return 1
  printf '%s\n' "$out" | awk 'NF>=2 { print $1, $2; exit }'
}

# verify_upload FILE OBJECT_URL   compares the stored size and MD5 with the local file; sets OFFSITE_MD5 or UP_REASON
verify_upload() {
  local f="$1" obj="$2" stats rsize rmd5 lsize lmd5
  stats="$(object_stats "$obj")"
  if [ -z "$stats" ]; then
    UP_REASON="could not read the size and MD5 of the uploaded object: $(err_text)"
    return 1
  fi
  rsize="${stats%% *}"
  rmd5="${stats##* }"
  lsize="$(file_size "$f")"
  lmd5="$(local_md5 "$f")"
  if [ -z "$lmd5" ]; then
    UP_REASON="could not compute the local MD5"
    return 1
  fi
  if [ "$rsize" != "$lsize" ]; then
    UP_REASON="size in the bucket ${rsize} differs from the local size ${lsize}"
    return 1
  fi
  if [ "$rmd5" != "$lmd5" ]; then
    UP_REASON="MD5 in the bucket differs from the local MD5"
    return 1
  fi
  OFFSITE_MD5="$rmd5"
  return 0
}

# upload_and_verify FILE   uploads, verifies, retries once. Returns 0 only when the object in the bucket matches the file.
upload_and_verify() {
  local f="$1" obj="${BUCKET%/}/$(basename "$1")" attempt rc
  for attempt in 1 2; do
    "$GCLOUD" storage cp "$f" "$obj" >/dev/null 2>"$ERRFILE"
    rc=$?
    if [ "$rc" -ne 0 ]; then
      UP_REASON="gcloud storage cp failed (exit code ${rc}): $(err_text)"
      log upload WARN "attempt ${attempt} failed: ${UP_REASON}"
    else
      log upload ok "attempt ${attempt}: copied $(basename "$f") to the bucket"
      if verify_upload "$f" "$obj"; then
        log verify ok "size and MD5 in the bucket match the local file; size=$(file_size "$f") md5=${OFFSITE_MD5}"
        return 0
      fi
      log verify WARN "attempt ${attempt}: ${UP_REASON}"
    fi
    if [ "$attempt" -lt 2 ]; then sleep "$RETRY_SLEEP_SEC"; fi
  done
  return 1
}

# ---------------------------------------------------------------------------------------------------------------------
# Retention (only called after a verified upload; never touches the bucket)
# ---------------------------------------------------------------------------------------------------------------------

retention_cleanup() {
  local files=( "$BACKUP_DIR"/"${DB_NAME}"_20[0-9][0-9]-[0-9][0-9]-[0-9][0-9].dump )
  local older_min=$(( RETENTION_DAYS * 1440 ))
  local i f kept=0 deleted=0 names="" p_deleted=0 f_deleted=0 left old
  for (( i=${#files[@]}-1; i>=0; i-- )); do
    f="${files[$i]}"
    # The newest KEEP_MIN_DUMPS good dumps are always kept
    if [ "$(file_size "$f")" -ge "$MIN_BYTES" ] && [ "$kept" -lt "$KEEP_MIN_DUMPS" ]; then
      kept=$(( kept + 1 ))
      continue
    fi
    old="$(find "$f" -maxdepth 0 -mmin +"$older_min" 2>/dev/null)"
    if [ -n "$old" ]; then
      if rm -f -- "$f"; then
        deleted=$(( deleted + 1 ))
        names="${names} $(basename "$f")"
      else
        log retention WARN "could not delete $(basename "$f")"
      fi
    fi
  done
  # Leftover temporary files (older than 1 day) and old failed dumps
  for f in "$BACKUP_DIR"/"${DB_NAME}"_*.dump.partial; do
    old="$(find "$f" -maxdepth 0 -mmin +1440 2>/dev/null)"
    if [ -n "$old" ] && rm -f -- "$f"; then p_deleted=$(( p_deleted + 1 )); fi
  done
  for f in "$BACKUP_DIR"/"${DB_NAME}"_*.dump.failed-*; do
    old="$(find "$f" -maxdepth 0 -mmin +"$older_min" 2>/dev/null)"
    if [ -n "$old" ] && rm -f -- "$f"; then f_deleted=$(( f_deleted + 1 )); fi
  done
  files=( "$BACKUP_DIR"/"${DB_NAME}"_20[0-9][0-9]-[0-9][0-9]-[0-9][0-9].dump )
  left=${#files[@]}
  log retention ok "deleted_dumps=${deleted}${names:+ (${names# })} deleted_partial=${p_deleted} deleted_failed=${f_deleted} dumps_left=${left} older_than_days=${RETENTION_DAYS} nothing_deleted_in_bucket"
}

# ---------------------------------------------------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------------------------------------------------

main() {
  local arg v rc size

  for arg in "$@"; do
    case "$arg" in
      --dry-run) DRY_RUN=1 ;;
      -h|--help) usage; exit 0 ;;
      *) usage >&2; exit 64 ;;
    esac
  done

  trap on_exit EXIT
  trap 'exit 143' TERM INT HUP

  if [ -n "${DUMP_CMD_OVERRIDE+x}" ]; then TEST_MODE=1; fi
  if [ "$DRY_RUN" = 1 ] && [ "$TEST_MODE" = 1 ]; then MODE="dry-run+test"
  elif [ "$DRY_RUN" = 1 ]; then MODE="dry-run"
  elif [ "$TEST_MODE" = 1 ]; then MODE="test"
  fi

  ERRFILE="$(mktemp /tmp/receptionai-backup.err.XXXXXX)" || fail settings "cannot create a scratch file in /tmp"

  # Settings must make sense before anything runs
  for v in RETENTION_DAYS MIN_BYTES MIN_RATIO_PERCENT MIN_TOC_ENTRIES KEEP_MIN_DUMPS DUMP_TIMEOUT_SEC RETRY_SLEEP_SEC; do
    case "${!v}" in
      ''|*[!0-9]*) fail settings "${v} must be a whole number" ;;
    esac
  done
  for v in BACKUP_DIR LOG_FILE LOCK_FILE; do
    case "${!v}" in
      /?*) ;;
      *) fail settings "${v} must be an absolute path" ;;
    esac
  done
  cd /tmp || fail settings "cannot change to /tmp"

  # One run at a time: a second run exits at once
  if ! command -v flock >/dev/null 2>&1; then fail preflight "flock is not installed"; fi
  if ! exec 9>"$LOCK_FILE"; then fail lock "cannot open the lock file"; fi
  if ! flock -n 9; then
    log lock skipped "another backup run holds the lock; this run exits without doing anything"
    REPORTED=1
    exit 3
  fi

  DAY="$(date -u +%F)"
  TS="$(date -u +%Y%m%dT%H%M%SZ)"
  NAME="${DB_NAME}_${DAY}.dump"
  REF_DIR="$BACKUP_DIR"

  if [ "$DRY_RUN" = 1 ]; then
    WORK_DIR="$(mktemp -d /tmp/receptionai-backup.XXXXXX)" || fail settings "cannot create a temporary folder in /tmp"
  else
    WORK_DIR="$BACKUP_DIR"
    if [ ! -d "$WORK_DIR" ] && ! install -d -m 700 "$WORK_DIR"; then fail settings "cannot create ${WORK_DIR}"; fi
  fi
  FINAL="${WORK_DIR}/${NAME}"
  PARTIAL="${FINAL}.partial"

  log start ok "mode=${MODE} db=${DB_NAME} backup_dir=${BACKUP_DIR}"

  # a. dead-man's-switch ping: start
  if [ "$MODE" = "real" ]; then
    load_hc_url
    ping_hc /start
  else
    log ping skipped "mode=${MODE}: no pings are sent"
  fi

  # Preflight: the tools this run needs
  for v in pg_restore openssl base64 find stat; do
    command -v "$v" >/dev/null 2>&1 || fail preflight "${v} is not installed"
  done
  if [ "$TEST_MODE" != 1 ]; then
    command -v pg_dump >/dev/null 2>&1 || fail preflight "pg_dump is not installed"
    command -v sudo >/dev/null 2>&1 || fail preflight "sudo is not installed"
    command -v timeout >/dev/null 2>&1 || fail preflight "timeout is not installed"
  fi
  if [ "$MODE" = "real" ]; then
    [ -x "$GCLOUD" ] || command -v "$GCLOUD" >/dev/null 2>&1 || fail preflight "gcloud was not found (GCLOUD=${GCLOUD})"
    command -v curl >/dev/null 2>&1 || log preflight WARN "curl is not installed: pings cannot be sent"
  fi
  log preflight ok "tools found"

  # b. dump into the temporary name
  rm -f -- "$PARTIAL"
  if [ "$TEST_MODE" = 1 ]; then
    [ -f "$DUMP_CMD_OVERRIDE" ] || fail dump "DUMP_CMD_OVERRIDE is not an existing file"
    cp -- "$DUMP_CMD_OVERRIDE" "$PARTIAL" 2>"$ERRFILE" || fail dump "could not copy the test file: $(err_text)"
    log dump ok "test mode: copied a test file ($(file_size "$PARTIAL") bytes) instead of running pg_dump"
  else
    timeout "$DUMP_TIMEOUT_SEC" sudo -n -u postgres pg_dump -Fc "$DB_NAME" > "$PARTIAL" 2>"$ERRFILE"
    rc=$?
    if [ "$rc" -ne 0 ]; then
      mv -f -- "$PARTIAL" "${FINAL}.failed-${TS}" 2>/dev/null
      fail dump "pg_dump failed (exit code ${rc}): $(err_text)"
    fi
    log dump ok "pg_dump -Fc finished, $(file_size "$PARTIAL") bytes written to the temporary file"
  fi

  # c. validate, then (only then) give the real name
  if ! validate_dump "$PARTIAL"; then
    mv -f -- "$PARTIAL" "${FINAL}.failed-${TS}" 2>/dev/null
    fail validate "${VREASON}; the file was kept as ${NAME}.failed-${TS}"
  fi
  log validate ok "$VDETAIL"
  if ! mv -f -- "$PARTIAL" "$FINAL"; then fail rename "could not rename the checked dump to ${NAME}"; fi
  size="$(file_size "$FINAL")"
  log rename ok "${NAME} is in place (${size} bytes)"

  # d. upload and verify
  if [ "$MODE" = "real" ]; then
    upload_and_verify "$FINAL" || fail upload "the upload could not be verified after 2 attempts: ${UP_REASON}"
  else
    log upload skipped "mode=${MODE}: nothing is uploaded"
  fi

  # e. retention
  if [ "$MODE" = "real" ]; then
    retention_cleanup
  else
    log retention skipped "mode=${MODE}: nothing is deleted"
  fi

  # f. done
  log done ok "size=${size} duration=${SECONDS}s offsite_md5=${OFFSITE_MD5:-not-uploaded}"
  FINISHED=1
  if [ "$MODE" = "real" ]; then ping_hc ""; fi
  exit 0
}

# Run only when executed (a test can source this file to call single functions)
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  main "$@"
fi

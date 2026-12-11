#!/bin/sh
set -eu

DATA_DIR="${DATA_DIR:-/app/data}"
UMASK_VAL="${UMASK:-022}"

case "$UMASK_VAL" in
  [0-7][0-7][0-7]|[0-7][0-7][0-7][0-7])
    umask "$UMASK_VAL"
    ;;
  *)
    echo "[tunesync] Invalid UMASK '$UMASK_VAL', falling back to 022" >&2
    umask 022
    ;;
esac

# Avoid unwritable /root (0700) when running as arbitrary non-root UID
if [ -z "${HOME:-}" ] || [ "$HOME" = "/root" ]; then
  if [ "$(id -u)" != "0" ] || [ -n "${PUID:-}" ] || [ -n "${PGID:-}" ]; then
    export HOME="/tmp"
  fi
fi

# When started as root with PUID/PGID, fix DATA_DIR ownership and drop privileges
if [ "$(id -u)" = "0" ] && { [ -n "${PUID:-}" ] || [ -n "${PGID:-}" ]; }; then
  TARGET_UID="${PUID:-0}"
  TARGET_GID="${PGID:-$TARGET_UID}"

  case "$TARGET_UID" in
    ''|*[!0-9]*)
      echo "[tunesync] Invalid PUID '$TARGET_UID' (must be numeric)" >&2
      exit 1
      ;;
  esac
  case "$TARGET_GID" in
    ''|*[!0-9]*)
      echo "[tunesync] Invalid PGID '$TARGET_GID' (must be numeric)" >&2
      exit 1
      ;;
  esac

  mkdir -p "$DATA_DIR"
  if [ "$TARGET_UID" != "0" ] || [ "$TARGET_GID" != "0" ]; then
    chown -R "${TARGET_UID}:${TARGET_GID}" "$DATA_DIR" 2>/dev/null || true
    exec setpriv --reuid="$TARGET_UID" --regid="$TARGET_GID" --clear-groups "$@"
  fi
fi

mkdir -p "$DATA_DIR" 2>/dev/null || true
exec "$@"

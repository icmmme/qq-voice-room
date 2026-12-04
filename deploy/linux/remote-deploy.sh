#!/usr/bin/env bash
# Atomic release deployer and rollback helper for qq-voice-room on Linux VPS.
# Invoked over SSH via `bash -s -- <deploy|rollback> ...`.
set -euo pipefail

usage() {
  echo "usage: $0 deploy <remote_base> <release_id> <tarball_path> [keep_releases]" >&2
  echo "       $0 rollback <remote_base> [target_release_name]" >&2
  exit 2
}

validate_ident() {
  local value="$1"
  local label="$2"
  if [[ ! "$value" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "error: invalid ${label}: ${value}" >&2
    exit 2
  fi
}

validate_base() {
  local base="$1"
  if [[ -z "$base" || ! "$base" =~ ^/[^[:space:]]+$ ]]; then
    echo "error: invalid remote_base: ${base}" >&2
    exit 2
  fi
}

atomic_symlink() {
  local target="$1"
  local link_path="$2"
  local tmp_link
  tmp_link="$(dirname "$link_path")/.app.next.$$"
  rm -f "$tmp_link"
  ln -s "$target" "$tmp_link"
  mv -Tf "$tmp_link" "$link_path"
}

verify_service() {
  local unit="$1"
  sleep 2
  if ! systemctl is-active --quiet "$unit"; then
    echo "error: ${unit} is not active after 2s" >&2
    return 1
  fi
  local pid1
  pid1="$(systemctl show -p MainPID --value "$unit" 2>/dev/null || true)"
  if [[ ! "$pid1" =~ ^[0-9]+$ || "$pid1" -le 0 ]]; then
    echo "error: ${unit} has invalid MainPID (${pid1:-none})" >&2
    return 1
  fi

  sleep 3
  if ! systemctl is-active --quiet "$unit"; then
    echo "error: ${unit} exited within 5s" >&2
    return 1
  fi
  local pid2
  pid2="$(systemctl show -p MainPID --value "$unit" 2>/dev/null || true)"
  if [[ "$pid2" != "$pid1" ]]; then
    echo "error: ${unit} restarted unexpectedly (pid ${pid1} -> ${pid2:-none})" >&2
    return 1
  fi
  return 0
}

restart_and_verify() {
  local qr_active="$1"
  systemctl restart voiceroom.service
  if [[ "$qr_active" -eq 1 ]]; then
    systemctl restart voiceroom-qr-portal.service
  fi

  if ! verify_service voiceroom.service; then
    return 1
  fi
  if [[ "$qr_active" -eq 1 ]]; then
    if ! verify_service voiceroom-qr-portal.service; then
      return 1
    fi
  fi
  return 0
}

dump_logs() {
  local qr_active="$1"
  echo "=== recent voiceroom.service logs ===" >&2
  journalctl -u voiceroom.service -n 30 --no-pager >&2 || true
  if [[ "$qr_active" -eq 1 ]]; then
    echo "=== recent voiceroom-qr-portal.service logs ===" >&2
    journalctl -u voiceroom-qr-portal.service -n 30 --no-pager >&2 || true
  fi
}

cmd_deploy() {
  local remote_base="${1:-}"
  local release_id="${2:-}"
  local tarball_path="${3:-}"
  local keep_releases="${4:-5}"

  [[ -n "$remote_base" && -n "$release_id" && -n "$tarball_path" ]] || usage
  validate_base "$remote_base"
  validate_ident "$release_id" "release_id"
  if [[ ! "$keep_releases" =~ ^[0-9]+$ || "$keep_releases" -lt 2 ]]; then
    echo "error: keep_releases must be an integer >= 2 (got ${keep_releases})" >&2
    exit 2
  fi
  if [[ ! -f "$tarball_path" ]]; then
    echo "error: tarball not found: ${tarball_path}" >&2
    exit 1
  fi

  mkdir -p "$remote_base"
  exec 9>"${remote_base}/.deploy.lock"
  flock -w 120 9

  local releases_dir="${remote_base}/releases"
  local app_link="${remote_base}/app"
  local release_dir="${releases_dir}/${release_id}"
  local prev_file="${remote_base}/.previous_release"

  local prev_target=""
  local legacy_dir=0
  if [[ -L "$app_link" ]]; then
    prev_target="$(readlink -f "$app_link" || true)"
  elif [[ -d "$app_link" ]]; then
    legacy_dir=1
  fi

  mkdir -p "$releases_dir"
  rm -rf "$release_dir"
  mkdir -p "$release_dir"
  tar -xzf "$tarball_path" -C "$release_dir"
  rm -f "$tarball_path"

  local lock_source_dir=""
  if [[ -n "$prev_target" && -d "$prev_target" ]]; then
    lock_source_dir="$prev_target"
  elif [[ "$legacy_dir" -eq 1 && -d "$app_link" ]]; then
    lock_source_dir="$app_link"
  fi

  local copied_deps=0
  if [[ -n "$lock_source_dir" && -f "$lock_source_dir/package-lock.json" && -f "$release_dir/package-lock.json" && -d "$lock_source_dir/node_modules" ]]; then
    local old_lock new_lock
    old_lock="$(sha256sum "$lock_source_dir/package-lock.json" | awk '{print $1}')"
    new_lock="$(sha256sum "$release_dir/package-lock.json" | awk '{print $1}')"
    if [[ "$old_lock" == "$new_lock" ]]; then
      echo "[remote] package-lock.json unchanged; copying node_modules to ${release_id}..."
      cp -a "$lock_source_dir/node_modules" "$release_dir/node_modules"
      copied_deps=1
    fi
  fi

  if [[ "$copied_deps" -eq 0 ]]; then
    echo "[remote] installing production dependencies in ${release_id}..."
    (cd "$release_dir" && npm ci --omit=dev --no-audit --no-fund)
  fi

  if [[ "$legacy_dir" -eq 1 ]]; then
    local migrated_dir="${releases_dir}/legacy-${release_id}"
    rm -rf "$migrated_dir"
    mv "$app_link" "$migrated_dir"
    prev_target="$migrated_dir"
    echo "[remote] migrated legacy directory to ${migrated_dir}"
  fi

  atomic_symlink "$release_dir" "$app_link"
  if [[ -n "$prev_target" && "$prev_target" != "$release_dir" && -d "$prev_target" ]]; then
    printf '%s\n' "$prev_target" > "$prev_file"
  fi

  local qr_was_active=0
  if systemctl is-active --quiet voiceroom-qr-portal.service; then
    qr_was_active=1
  fi

  echo "[remote] restarting services for ${release_id} and verifying stability..."
  if ! restart_and_verify "$qr_was_active"; then
    echo "[remote] ERROR: service stability check failed for ${release_id}" >&2
    dump_logs "$qr_was_active"
    if [[ -n "$prev_target" && -d "$prev_target" ]]; then
      echo "[remote] rolling back ${app_link} -> ${prev_target}..." >&2
      atomic_symlink "$prev_target" "$app_link"
      systemctl restart voiceroom.service || true
      if [[ "$qr_was_active" -eq 1 ]]; then
        systemctl restart voiceroom-qr-portal.service || true
      fi
      echo "[remote] rollback completed to ${prev_target}" >&2
    else
      echo "[remote] WARN: no previous release directory available for automatic rollback" >&2
    fi
    exit 1
  fi

  # Prune old releases while keeping newest $keep_releases and protecting active/previous.
  local count=0
  while IFS= read -r dir; do
    [[ -n "$dir" && -d "$dir" ]] || continue
    count=$((count + 1))
    if [[ "$count" -gt "$keep_releases" && "$dir" != "$release_dir" && "$dir" != "$prev_target" ]]; then
      rm -rf "$dir"
    fi
  done < <(ls -1dt "${releases_dir}"/* 2>/dev/null || true)

  echo "[remote] deploy complete: ${app_link} -> ${release_dir}"
  systemctl --no-pager -l status voiceroom.service | head -n 15
}

cmd_rollback() {
  local remote_base="${1:-}"
  local target_name="${2:-}"

  [[ -n "$remote_base" ]] || usage
  validate_base "$remote_base"

  mkdir -p "$remote_base"
  exec 9>"${remote_base}/.deploy.lock"
  flock -w 120 9

  local releases_dir="${remote_base}/releases"
  local app_link="${remote_base}/app"
  local prev_file="${remote_base}/.previous_release"

  local current_target=""
  if [[ -L "$app_link" ]]; then
    current_target="$(readlink -f "$app_link" || true)"
  fi

  local target_dir=""
  if [[ -n "$target_name" ]]; then
    validate_ident "$target_name" "target_release_name"
    target_dir="${releases_dir}/${target_name}"
  elif [[ -f "$prev_file" ]]; then
    target_dir="$(tr -d '\r\n' < "$prev_file")"
  fi

  if [[ -z "$target_dir" || ! -d "$target_dir" || "$target_dir" == "$current_target" ]]; then
    target_dir=""
    while IFS= read -r candidate; do
      [[ -n "$candidate" && -d "$candidate" && "$candidate" != "$current_target" ]] || continue
      target_dir="$candidate"
      break
    done < <(ls -1dt "${releases_dir}"/* 2>/dev/null || true)
  fi

  if [[ -z "$target_dir" || ! -d "$target_dir" ]]; then
    echo "error: no valid target release found to roll back to" >&2
    exit 1
  fi
  if [[ "$target_dir" == "$current_target" ]]; then
    echo "error: ${app_link} already points to ${target_dir}" >&2
    exit 1
  fi

  local qr_was_active=0
  if systemctl is-active --quiet voiceroom-qr-portal.service; then
    qr_was_active=1
  fi

  atomic_symlink "$target_dir" "$app_link"
  if [[ -n "$current_target" && -d "$current_target" ]]; then
    printf '%s\n' "$current_target" > "$prev_file"
  fi

  echo "[remote] rolled back ${app_link} -> ${target_dir}; restarting services..."
  if ! restart_and_verify "$qr_was_active"; then
    dump_logs "$qr_was_active"
    echo "error: rollback target ${target_dir} failed stability check" >&2
    exit 1
  fi

  echo "[remote] rollback complete: ${app_link} -> ${target_dir}"
  systemctl --no-pager -l status voiceroom.service | head -n 15
}

SUBCOMMAND="${1:-}"
shift || true
case "$SUBCOMMAND" in
  deploy) cmd_deploy "$@" ;;
  rollback) cmd_rollback "$@" ;;
  *) usage ;;
esac

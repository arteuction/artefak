#!/usr/bin/env bash
# A backup of an installation of docker-compose.nestjs.yml: its database and its files.
#
#   deploy/nestjs/backup.sh save <new directory>
#   deploy/nestjs/backup.sh restore <directory> [--replace]
#
# A backup has everything about people and payments. Keep it on another computer, where only you can read it.
# The secrets of the installation are not in it: after a restore on a new computer everybody has to sign in again.
#
# After a restore the background jobs stay off, because what happened after the backup is not in the database: an auction
# could close with old bids. The script says what to look at, and how to start them.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
compose() { docker compose -f "$root/docker-compose.nestjs.yml" "$@"; }
fail() { echo "$1" >&2; exit 1; }
# The password stays inside the container.
dump() { compose exec -T mariadb sh -c 'exec mariadb-dump --single-transaction --quick --hex-blob --no-tablespaces --skip-dump-date -u"$MARIADB_USER" -p"$MARIADB_PASSWORD" "$MARIADB_DATABASE"'; }
sql() { compose exec -T mariadb sh -c 'exec mariadb -N -u"$MARIADB_USER" -p"$MARIADB_PASSWORD" "$@"' sql "$@"; }
# The storage keeps the type of a file and who may see it in extended attributes.
files() { compose run --rm --no-deps -T backup "$1"; }
TAR="tar --xattrs --xattrs-include='user.*' -C /data"

save() {
  local to="$1" part="$1.unfinished"
  [ ! -e "$to" ] || fail "$to exists already."
  [ ! -e "$part" ] || fail "$part is left from a backup that did not end. Delete it first."
  umask 077
  mkdir -p "$part"
  # The files after the database: a file that no row knows does no harm, a row without its file does.
  dump | gzip -n > "$part/database.sql.gz"
  [[ "$(gzip -dc "$part/database.sql.gz" | tail -n 1)" == '-- Dump completed'* ]] || fail 'The database was not written to the end.'
  # 1: a file changed while it was read. It is a new one, and the database of this backup does not know it.
  files "$TAR -cf - . || [ \$? -eq 1 ]" > "$part/files.tar"
  (cd "$part" && sha256sum database.sql.gz files.tar > SHA256SUMS)
  mv "$part" "$to"
  echo "Saved in $to: $(du -sh "$to" | cut -f1)."
}

restore() {
  local from="$1" replace="${2:-}" name people=0
  [ -f "$from/SHA256SUMS" ] || fail "$from is not a backup."
  (cd "$from" && sha256sum --check --quiet SHA256SUMS) || fail "$from is damaged. Nothing was changed."
  compose up -d --wait mariadb
  name="$(compose exec -T mariadb printenv MARIADB_DATABASE | tr -d '\r')"
  if [ "$(echo "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = '$name' AND table_name = 'users'" | sql)" != 0 ]; then
    people="$(echo 'SELECT COUNT(*) FROM users' | sql "$name" | tr -d '\r')"
  fi
  [ "$people" = 0 ] || [ "$replace" = --replace ] || fail "This installation has $people people. --replace deletes it and puts the backup in its place. Save it first if anybody may still need it."

  compose stop website api storage
  echo "DROP DATABASE \`$name\`; CREATE DATABASE \`$name\`" | sql
  gzip -dc "$from/database.sql.gz" | sql "$name"
  files "find /data -mindepth 1 -delete; $TAR -xf -" < "$from/files.tar"
  # Tables that are newer than the backup are made now.
  BACKGROUND_JOBS=false compose up -d --wait website
  echo
  echo 'The backup is in place. What to look at now:'
  local done=0
  compose exec -T api node dist/commands/after-restore.js || done=$?
  echo
  echo 'The website works, and its background jobs are off. Before you start them, the command can be used again:'
  echo '  docker compose -f docker-compose.nestjs.yml exec api node dist/commands/after-restore.js'
  echo 'To start them:'
  echo '  docker compose -f docker-compose.nestjs.yml up -d website'
  return "$done"
}

case "${1:-} $#" in
  'save 2') save "${2%/}" ;;
  'restore 2') restore "${2%/}" ;;
  'restore 3') [ "$3" = --replace ] || fail "Unknown option $3."; restore "${2%/}" "$3" ;;
  *) sed -n '2,5p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; exit 2 ;;
esac

#!/usr/bin/env bash
# A backup of an installation of docker-compose.nestjs.yml: its database and its files.
#
#   deploy/nestjs/backup.sh save <new directory>
#   deploy/nestjs/backup.sh restore <directory> [--replace]
#   deploy/nestjs/backup.sh catch-up [--auctions-until=2027-01-05T18:00:00Z]
#   deploy/nestjs/backup.sh start-jobs
#
# A backup has everything about people and payments. Keep it on another computer, where only you can read it.
# The secrets of the installation are not in it: after a restore on a new computer everybody has to sign in again.
#
# What happened after the backup is not in the database. So `restore` ends with `catch-up`, which asks Stripe about it.
# The website opens only when that went well. The background jobs stay off until `start-jobs`, also after a new start
# of the computer: an auction could close with old bids.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
me='deploy/nestjs/backup.sh'
compose() { docker compose -f "$root/docker-compose.nestjs.yml" "$@"; }
fail() { echo "$1" >&2; exit 1; }
# The password stays inside the container.
dump() { compose exec -T mariadb sh -c 'exec mariadb-dump --single-transaction --quick --hex-blob --no-tablespaces --skip-dump-date -u"$MARIADB_USER" -p"$MARIADB_PASSWORD" "$MARIADB_DATABASE"' < /dev/null; }
sql() { compose exec -T mariadb sh -c 'exec mariadb -N -u"$MARIADB_USER" -p"$MARIADB_PASSWORD" "$@"' sql "$@"; }
# A shell that sees the files in /data and the secrets in /secrets.
inside() { compose run --rm --no-deps -T backup "$1"; }
# The storage keeps the type of a file and who may see it in extended attributes.
TAR="tar --xattrs --xattrs-include='user.*' -C /data"

# Where a restore is: restoring, restored, caught-up, or normal. The API reads it each time it starts.
state() { inside 'cat /secrets/state 2> /dev/null || echo normal' < /dev/null | tr -d '\r\n'; }
set_state() { inside "echo $1 > /secrets/state" < /dev/null; }
# Only a number is an answer.
number() { local answer; answer="$(tr -d '\r\n ')"; [[ "$answer" =~ ^[0-9]+$ ]] || fail 'The database or the files could not be read. Nothing was changed.'; echo "$answer"; }

save() {
  local to="$1" part="$1.unfinished"
  [ ! -e "$to" ] || fail "$to exists already."
  [ ! -e "$part" ] || fail "$part is left from a backup that did not end. Delete it first."
  [ "$(state)" != restoring ] || fail 'The data is not complete, because a restore did not end.'
  umask 077
  mkdir -p "$part"
  # The files after the database: a file that no row knows does no harm, a row without its file does.
  dump | gzip -n > "$part/database.sql.gz"
  [[ "$(gzip -dc "$part/database.sql.gz" | tail -n 1)" == '-- Dump completed'* ]] || fail 'The database was not written to the end.'
  # 1: a file changed while it was read. It is a new one, and the database of this backup does not know it.
  inside "$TAR -cf - . || [ \$? -eq 1 ]" < /dev/null > "$part/files.tar"
  (cd "$part" && sha256sum database.sql.gz files.tar > SHA256SUMS)
  mv "$part" "$to"
  echo "Saved in $to: $(du -sh "$to" | cut -f1)."
}

restore() {
  local from="$1" replace="${2:-}" name tables people=0 files=0
  [ -f "$from/SHA256SUMS" ] || fail "$from is not a backup."
  (cd "$from" && sha256sum --check --quiet SHA256SUMS) || fail "$from is damaged. Nothing was changed."
  compose up -d --wait mariadb
  name="$(compose exec -T mariadb printenv MARIADB_DATABASE < /dev/null | tr -d '\r')"
  if [ "$replace" != --replace ] && [ "$(state)" != restoring ]; then
    tables="$(echo "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = '$name' AND table_name = 'users'" | sql | number)"
    [ "$tables" = 0 ] || people="$(echo 'SELECT COUNT(*) FROM users' | sql "$name" | number)"
    files="$(inside 'find /data -type f | wc -l' < /dev/null | number)"
    [ "$people $files" = '0 0' ] || fail "This installation has $people people and $files files. --replace deletes them and puts the backup in their place. Save them first if anybody may still need them."
  fi

  compose --profile stripe stop website api storage stripe
  set_state restoring
  trap 'echo "NOT FINISHED: the data is not complete, and the API does not start with it. Use the same command again." >&2' EXIT
  echo "DROP DATABASE \`$name\`; CREATE DATABASE \`$name\`" | sql
  gzip -dc "$from/database.sql.gz" | sql "$name"
  inside "find /data -mindepth 1 -delete; $TAR -xf -" < "$from/files.tar"
  set_state restored
  trap - EXIT
  echo 'The backup is in place.'
  catch_up
}

catch_up() {
  case "$(state)" in
    restored | caught-up) ;;
    restoring) fail 'The restore did not end. Use it again.' ;;
    *) fail 'This is only for the time between "restore" and "start-jobs".' ;;
  esac
  # Nobody can use the API yet. Starting it makes the tables that are newer than the backup.
  compose up -d --build --wait api
  echo 'What happened after the backup:'
  compose exec -T api node dist/commands/after-restore.js "$@" < /dev/null || fail "
The background jobs are off, and the website does not open by itself. Next: $me catch-up"
  set_state caught-up
  compose up -d --wait website
  echo "
The website is open, and its background jobs are off. Read the lines above first. When all is right: $me start-jobs"
}

start_jobs() {
  case "$(state)" in
    caught-up | normal) ;; # normal: this command was interrupted
    *) fail "First: $me catch-up" ;;
  esac
  set_state normal
  compose restart api
  compose up -d --wait website
  echo 'The background jobs run again.'
}

case "${1:-} $#" in
  'save 2') save "${2%/}" ;;
  'restore 2') restore "${2%/}" ;;
  'restore 3') [ "$3" = --replace ] || fail "Unknown option $3."; restore "${2%/}" "$3" ;;
  'catch-up 1') catch_up ;;
  'catch-up 2') catch_up "$2" ;;
  'start-jobs 1') start_jobs ;;
  *) sed -n '2,7p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; exit 2 ;;
esac

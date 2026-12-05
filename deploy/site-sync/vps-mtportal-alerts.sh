#!/bin/sh
# /usr/local/sbin/mtportal-alerts — пересылает тревоги портала (вход звонком, Telegram-коды) в Telegram.
# Портал пишет файлы portal-data/alerts/<вид>.txt; скрипт шлёт их тем же ботом, что mtsite-sync
# (/etc/mtbackup.env), не чаще раза в час на каждый вид, и удаляет отправленные.
# Cron: */5 * * * * root /usr/local/sbin/mtportal-alerts. Тест: mtportal-alerts test-alert.
set -u
DIR=/opt/mastertrans-github-preview/portal-data/alerts
STATE=/var/lib/mtportal-alerts
mkdir -p "$STATE"
exec 9>"$STATE/lock"
flock -n 9 || exit 0

tg_send() {
  [ -f /etc/mtbackup.env ] || return 1
  . /etc/mtbackup.env
  # api.telegram.org с VPS часто недоступен по DNS — как в mtbackup, пробуем прямые IP.
  for ip in "" 149.154.167.220 149.154.167.99 149.154.175.100; do
    r=""; [ -n "$ip" ] && r="--resolve api.telegram.org:443:$ip"
    # shellcheck disable=SC2086
    code=$(curl -s -m 15 $r -o /dev/null -w '%{http_code}' "https://api.telegram.org/bot${TG_TOKEN}/sendMessage" \
      --data-urlencode "chat_id=${TG_CHAT}" --data-urlencode "text=$1")
    [ "$code" = 200 ] && return 0
  done
  return 1
}

if [ "${1:-}" = test-alert ]; then tg_send "Мастертранс, вход в ЛК (тест): проверка тревог портала."; exit $?; fi

[ -d "$DIR" ] || exit 0
for f in "$DIR"/*.txt; do
  [ -f "$f" ] || continue
  kind=$(basename "$f" .txt)
  case "$kind" in *[!a-z0-9-]*) rm -f "$f"; continue ;; esac
  if [ -f "$STATE/$kind" ] && [ -n "$(find "$STATE/$kind" -mmin -60)" ]; then
    rm -f "$f"; continue
  fi
  text=$(head -c 600 "$f")
  tg_send "Мастертранс, вход в ЛК: $text" && touch "$STATE/$kind" && rm -f "$f"
done

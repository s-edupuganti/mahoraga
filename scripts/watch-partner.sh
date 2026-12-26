#!/usr/bin/env bash
# Prints one line for each thing the other person does on GitHub, for Monitor to turn into events.
# An unchanged reply (304) costs nothing against GitHub's hourly limit; reading the board does.
set -o pipefail

me=${1:-}
side=${2:-}
if [ $# -ne 2 ] || ! [[ "$me" =~ ^[A-Za-z0-9-]+$ && "$side" =~ ^(Shell|Core)$ ]]; then
  echo "usage: watch-partner.sh <my-github-login> <Shell|Core>" >&2
  exit 2
fi

cd "$(dirname "$0")/.." || exit 1
api=repos/s-edupuganti/mahoraga
board=.agents/skills/feature-board/scripts/board.sh
poll_seconds=60
polls_per_board_read=5
back_off_seconds=300

# Kept between runs, so nothing is missed while a watch is being started again.
state=${WATCH_STATE_DIR:-$(git rev-parse --path-format=absolute --git-common-dir)/watch-partner-$me}
mkdir -p "$state" || exit 1

theirs="select(.user.login != \"$me\" and .user.type != \"Bot\")"
tab=$'\t'
body=
etag=
trouble=
last_trouble=

# Says once that something is wrong, and once that it is over.
report_trouble() {
  if [ "$trouble" != "$last_trouble" ]; then
    echo "${trouble:-GitHub answers again}"
  fi
  last_trouble=$trouble
}

# fetch <name> <path> <jq filter>: 0 with $body when something changed, 1 when not, 2 when limited.
fetch() {
  local reply status
  etag=$(cat "$state/$1.etag" 2>/dev/null)
  reply=$(gh api -i ${etag:+-H "If-None-Match: $etag"} "$2" --jq "$3" 2>/dev/null | tr -d '\r')
  status=$(sed -n '1s/^HTTP[^ ]* \([0-9]*\).*/\1/p' <<<"$reply")
  case "$status" in
    200 | 304)
      [ "$status" = 200 ] || return 1
      etag=$(sed -n '1,/^$/s/^[Ee][Tt][Aa][Gg]: //p' <<<"$reply")
      body=$(sed '1,/^$/d' <<<"$reply")
      ;;
    403 | 429) return 2 ;;
    *)
      trouble="Cannot read GitHub (${status:-no reply}); still trying"
      return 1
      ;;
  esac
}

pulls() {
  local number status sha title before
  fetch pulls "$api/pulls?state=all&sort=updated&direction=desc&per_page=100" \
    ".[] | $theirs | [.number, (if .merged_at then \"merged\" else .state end), .head.sha, .title] | @tsv" ||
    return $?
  if [ -f "$state/pulls" ]; then
    while IFS=$tab read -r number status sha title; do
      [ -n "$number" ] || continue
      before=$(grep "^$number$tab" "$state/pulls")
      [ "$before" != "$number$tab$status$tab$sha$tab$title" ] || continue
      if [ "$status" = open ]; then
        if [ -z "$before" ]; then status=opened; else status=updated; fi
      elif [[ "$before" == "$number$tab$status$tab"* ]]; then
        status=updated
      fi
      echo "PR #$number $status: $title"
    done <<<"$body"
  fi
  # Pull requests too old for the list stay known, so a comment on one does not make it news.
  before=$(cat "$state/pulls" 2>/dev/null)
  printf '%s\n' "$body" "$before" | awk -F "$tab" 'NF && !seen[$1]++' >"$state/pulls"
  echo "$etag" >"$state/pulls.etag"
}

comments() {
  local id issue login text last
  fetch comments "$api/issues/comments?sort=created&direction=desc&per_page=30" \
    ".[] | $theirs | [.id, (.issue_url | split(\"/\") | last), .user.login, (.body | gsub(\"\\\\s+\"; \" \") | .[0:220])] | join(\"\\t\")" ||
    return $?
  last=$(cat "$state/last-comment" 2>/dev/null)
  while IFS=$tab read -r id issue login text; do
    [ -n "$id" ] || continue
    if [ -n "$last" ] && [ "$id" -gt "$last" ]; then
      echo "comment on #$issue by $login: $text"
    fi
    echo "$id" >"$state/last-comment"
  done <<<"$(sort -n <<<"$body")"
  [ -f "$state/last-comment" ] || echo 0 >"$state/last-comment"
  echo "$etag" >"$state/comments.etag"
}

ready_cards() {
  local cards
  if ! cards=$("$board" next "$side" 2>&1); then
    [[ "$cards" != *"rate limit"* ]] || return 2
    trouble="Cannot read the board; still trying"
    return 1
  fi
  if [ "$cards" != "$(cat "$state/ready" 2>/dev/null)" ]; then
    [ -z "$cards" ] || sed "s/^/Ready for $side: /" <<<"$cards"
    printf '%s\n' "$cards" >"$state/ready"
  fi
}

round() {
  pulls
  [ $? -ne 2 ] || return 2
  comments
  [ $? -ne 2 ] || return 2
  if [ $((polls % polls_per_board_read)) -eq 0 ]; then
    ready_cards
    [ $? -ne 2 ] || return 2
  fi
}

polls=0
while true; do
  trouble=
  round
  if [ $? -eq 2 ]; then
    trouble="GitHub is refusing requests (rate limit); asking again in 5 minutes"
    report_trouble
    sleep "$back_off_seconds"
  else
    report_trouble
    polls=$((polls + 1))
    sleep "$poll_seconds"
  fi
done

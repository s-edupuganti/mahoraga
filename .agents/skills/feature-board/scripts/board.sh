#!/usr/bin/env bash
# Reads and moves cards on the Mahoraga board. Usage is in ../SKILL.md.
set -euo pipefail
owner=s-edupuganti
number=3
repo="$owner/mahoraga"

usage() {
  echo "usage: board.sh list | next <Shell|Core> | add <issue> <column> <Shell|Core|Either> | move <issue> <column> | claim <issue> <branch>" >&2
  exit 2
}

item_id() {
  local id
  id=$(gh project item-list "$number" --owner "$owner" --limit 100 --format json \
    --jq ".items[] | select(.content.number == $1 and .content.repository == \"$repo\") | .id")
  [ -n "$id" ] || { echo "Issue $1 is not on the board; use add." >&2; exit 1; }
  echo "$id"
}

# set_field <item> <field> <option>
set_field() {
  local ids project
  ids=$(gh project field-list "$number" --owner "$owner" --format json \
    --jq ".fields[] | select(.name == \"$2\") | .id + \" \" + (.options[] | select(.name == \"$3\") | .id)")
  [ -n "$ids" ] || { echo "$2 has no option \"$3\"." >&2; exit 1; }
  project=$(gh project view "$number" --owner "$owner" --format json --jq .id)
  gh project item-edit --id "$1" --project-id "$project" \
    --field-id "${ids% *}" --single-select-option-id "${ids#* }" >/dev/null
}

command=${1:-}
case "$command" in
  list) [ $# -eq 1 ] || usage ;;
  add) [ $# -eq 4 ] || usage ;;
  move | claim) [ $# -eq 3 ] || usage ;;
  next) [ $# -eq 2 ] && { [ "$2" = Shell ] || [ "$2" = Core ]; } || usage ;;
  *) usage ;;
esac
if [ "$command" != list ] && [ "$command" != next ]; then
  [[ "$2" =~ ^[0-9]+$ ]] || usage
fi

case "$command" in
  list)
    items=$(gh project item-list "$number" --owner "$owner" --limit 100 --format json)
    for column in Ideas Ready "In progress" "In review" Done; do
      echo "## $column"
      jq -r --arg column "$column" '.items[] | select(.status == $column)
        | "#\(.content.number) [\(.side // "?")] \(.content.title)"' <<<"$items"
    done
    ;;
  next)
    gh project item-list "$number" --owner "$owner" --limit 100 --format json |
      jq -r --arg side "$2" '.items[]
        | select(.status == "Ready" and (.side == $side or .side == "Either"))
        | "#\(.content.number) [\(.side)] \(.content.title)"'
    ;;
  claim)
    status=$(gh project item-list "$number" --owner "$owner" --limit 100 --format json \
      --jq ".items[] | select(.content.number == $2 and .content.repository == \"$repo\") | .status")
    [ "$status" = Ready ] || { echo "#$2 is ${status:-not on the board}, not Ready." >&2; exit 1; }
    item=$(item_id "$2")
    # Two sessions can both see Ready, so the first "Taken" comment of the last minute decides.
    comments="repos/$repo/issues/$2/comments"
    mine=$(gh api "$comments" -f body="Taken, on branch $3." \
      --jq '"\(.id) \(.created_at | fromdateiso8601 - 60 | todate)"')
    read -r id since <<<"$mine"
    withdraw() { gh api -X DELETE "repos/$repo/issues/comments/$id" >/dev/null; }
    first=$(gh api "$comments?since=$since&per_page=100" \
      --jq "[.[] | select((.body | startswith(\"Taken, on branch\"))
        and .created_at >= \"$since\" and .id < $id) | .user.login][0] // empty") || {
      withdraw
      echo "Could not check whether someone else took #$2, so it is not claimed." >&2
      exit 1
    }
    if [ -n "$first" ]; then
      withdraw
      echo "#$2 was just taken by $first." >&2
      exit 1
    fi
    gh issue edit "$2" --repo "$repo" --add-assignee @me >/dev/null
    set_field "$item" Status "In progress"
    echo "#$2 claimed on $3"
    ;;
  add)
    item=$(gh project item-add "$number" --owner "$owner" \
      --url "https://github.com/$repo/issues/$2" --format json --jq .id)
    set_field "$item" Status "$3"
    set_field "$item" Side "$4"
    echo "#$2 added to $3"
    ;;
  move)
    item=$(item_id "$2")
    set_field "$item" Status "$3"
    echo "#$2 moved to $3"
    ;;
esac

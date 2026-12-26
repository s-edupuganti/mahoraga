#!/usr/bin/env bash
# Reads and moves cards on the Mahoraga board. Usage is in ../SKILL.md.
set -euo pipefail
owner=s-edupuganti
number=3
repo="$owner/mahoraga"

usage() {
  echo "usage: board.sh list | add <issue> <column> <Shell|Core|Either> | move <issue> <column>" >&2
  exit 2
}

item_id() {
  local id
  id=$(gh project item-list "$number" --owner "$owner" --limit 500 --format json \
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
  move) [ $# -eq 3 ] || usage ;;
  *) usage ;;
esac
if [ "$command" != list ]; then
  [[ "$2" =~ ^[0-9]+$ ]] || usage
fi

case "$command" in
  list)
    items=$(gh project item-list "$number" --owner "$owner" --limit 500 --format json)
    for column in Ideas Ready "In progress" "In review" Done; do
      echo "## $column"
      jq -r --arg column "$column" '.items[] | select(.status == $column)
        | "#\(.content.number) [\(.side // "?")] \(.content.title)"' <<<"$items"
    done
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

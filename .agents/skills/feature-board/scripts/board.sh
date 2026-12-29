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

# Ask for project 3's Status and Side fields only. gh follows the Link headers.
# Validate the whole snapshot before printing a queue or posting a claim.
read_items() {
  gh api -H 'X-GitHub-Api-Version: 2026-03-10' --paginate --slurp \
    "users/$owner/projectsV2/$number/items?per_page=100&fields[]=465733325&fields[]=465733337" |
    jq -ce --arg url "https://api.github.com/repos/$repo" '
      def field($name): first(.fields[]? | select(.name == $name) | .value.name.raw) // null;
      if type != "array" or length == 0 or any(.[]; type != "array" or length > 100)
        or any(.[:-1][]; length != 100) or (length > 1 and last == [])
        or any(.[][]; (.content_type | type) != "string"
          or (.content_type == "Issue" and .archived_at == null and (.content.repository_url | type) != "string"))
      then error("Incomplete board response") else . end
      | [ .[][] | select(.content_type == "Issue" and .archived_at == null
          and .content.repository_url == $url)
          | {id: .node_id, number: .content.number, title: .content.title,
             status: field("Status"), side: field("Side")} ]
      | if any(.[]; (.id | type) != "string" or .id == "" or (.number | type) != "number"
          or (.title | type) != "string") or (unique_by(.number) | length) != length
        then error("Incomplete or repeated board issue") else . end'
}

# Resolve the edit before posting a claim, so a failed lookup leaves no Taken comment.
prepare_edit() {
  local ids project
  ids=$(gh project field-list "$number" --owner "$owner" --format json \
    --jq ".fields[] | select(.name == \"$2\") | .id + \" \" + (.options[] | select(.name == \"$3\") | .id)")
  [ -n "$ids" ] || { echo "$2 has no option \"$3\"." >&2; exit 1; }
  project=$(gh project view "$number" --owner "$owner" --format json --jq .id)
  [ -n "$project" ] || { echo "Missing board ID." >&2; exit 1; }
  edit=(gh project item-edit --id "$1" --project-id "$project" \
    --field-id "${ids% *}" --single-select-option-id "${ids#* }")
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

if [ "$command" != add ]; then
  items=$(read_items)
fi
if [ "$command" = move ] || [ "$command" = claim ]; then
  selected=$(jq -r --arg issue "$2" '.[] | select((.number | tostring) == $issue)
    | [.id, .status] | @tsv' <<<"$items")
  IFS=$'\t' read -r item status <<<"$selected"
fi

case "$command" in
  list)
    for column in Ideas Ready "In progress" "In review" Done; do
      echo "## $column"
      jq -r --arg column "$column" '.[] | select(.status == $column)
        | "#\(.number) [\(.side // "?")] \(.title)"' <<<"$items"
    done
    ;;
  next)
    jq -r --arg side "$2" '.[]
      | select(.status == "Ready" and (.side == $side or .side == "Either"))
      | "#\(.number) [\(.side)] \(.title)"' <<<"$items"
    ;;
  claim)
    [ "$status" = Ready ] || { echo "#$2 is ${status:-not on the board}, not Ready." >&2; exit 1; }
    prepare_edit "$item" Status "In progress"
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
    "${edit[@]}" >/dev/null
    echo "#$2 claimed on $3"
    ;;
  add)
    item=$(gh project item-add "$number" --owner "$owner" \
      --url "https://github.com/$repo/issues/$2" --format json --jq .id)
    prepare_edit "$item" Status "$3"
    "${edit[@]}" >/dev/null
    prepare_edit "$item" Side "$4"
    "${edit[@]}" >/dev/null
    echo "#$2 added to $3"
    ;;
  move)
    [ -n "$item" ] || { echo "Issue $2 is not on the board; use add." >&2; exit 1; }
    prepare_edit "$item" Status "$3"
    "${edit[@]}" >/dev/null
    echo "#$2 moved to $3"
    ;;
esac

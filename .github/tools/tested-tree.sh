#!/usr/bin/env bash
# tested-tree — was the code of this tag tested on a pull request? (parent ADR-096)
#
# The tests run once, on the pull request: not again on main, not on a tag. On a tag, and so in a release before anything
# is built or published, this takes their place. It runs no test. It passes only when both hold:
#   1. the tree of the tagged commit is the tree of the head of a pull request merged into main, and gates.yml passed on
#      that head. The ruleset merges a branch only when it is up to date with main, so what that run tested is the merged
#      tree;
#   2. a successful pull_request run of gates.yml still has the coverage report of that head, or of a commit below it that
#      differs from it in documentation only (such a run skips the tests, ADR-085).
# It then writes the id of that run to $GITHUB_OUTPUT as `coverage_run`: the Qodana job takes the report from there.
# Everything fails closed: an API or git error fails the tag.
#
#   bash .github/tools/tested-tree.sh     # at the top of a checkout of the tagged commit, with its whole history
#
# Needs curl, git, node, and GITHUB_TOKEN (actions and pull-requests read), GITHUB_API_URL and GITHUB_REPOSITORY.
# Identical in the root and the seven package repositories: ./scripts/hooks-drift-check.sh refuses a copy that differs
# from the root's; ./scripts/tested-tree-selftest.sh proves the root's.

set -euo pipefail

# The API calls and the documentation-only rule are the ones gates.yml already uses.
# shellcheck source=../../.githooks/docs-only.sh
. "$(dirname "${BASH_SOURCE[0]}")/../../.githooks/docs-only.sh"

# How many commits, from the head of the pull request down, may hold the run that tested.
DEPTH=50
# How many pages of 100 successful pull request runs are read, newest first.
PAGES=3

refuse() {
	echo "::error title=Untested tree::$1" >&2
	exit 1
}

# $1 = JavaScript that reads `answer`, the JSON on stdin.
# ⚠️ stdin is read as bytes, never with an encoding: readFileSync(0, 'utf8') overflows its heap buffer when a pipe delivers
# short reads, as bash's printf makes it do, and node then dies with a segmentation fault (nodejs/node#66341; fixed in
# node 26.14.0).
pick() {
	node -e "const answer = JSON.parse(require('node:fs').readFileSync(0).toString()); $1"
}

# $1 = a query. One line, "<run id> <head sha> <tree of the head>", for each successful pull_request run of gates.yml.
# What the query asked for is checked again here: a filter that stopped working must not choose the run.
runs() {
	local response
	response="$(qpanel_ci_api "$url/actions/workflows/gates.yml/runs?event=pull_request&status=success&per_page=100&$1")" || return 1
	printf '%s' "$response" | pick '
		for (const run of answer.workflow_runs) {
			if (run.event !== "pull_request" || run.conclusion !== "success") continue
			console.log(run.id + " " + run.head_sha + " " + run.head_commit?.tree_id)
		}'
}

# $1 = a run id. Succeeds when the run still has its coverage report.
kept() {
	local response
	response="$(qpanel_ci_api "$url/actions/runs/$1/artifacts?name=coverage-lcov&per_page=100")" ||
		refuse "the artifacts of run $1 could not be read."
	printf '%s' "$response" | pick '
		if (!answer.artifacts.some((artifact) => artifact.name === "coverage-lcov" && artifact.expired === false)) process.exit(1)'
}

url="$(qpanel_ci_repository_url)" || refuse 'GITHUB_TOKEN, GITHUB_API_URL or GITHUB_REPOSITORY is not set.'
commit="$(git rev-parse --verify 'HEAD^{commit}')"
tree="$(git rev-parse --verify 'HEAD^{tree}')"

# 1. A pull request merged into main whose head has this tree, and passed.
response="$(qpanel_ci_api "$url/commits/$commit/pulls?per_page=100")" || refuse "the pull requests of $commit could not be read."
pulls="$(printf '%s' "$response" | pick '
	for (const pull of answer) if (pull.merged_at && pull.base?.ref === "main") console.log(pull.number + " " + pull.head.sha)')" ||
	refuse "the pull requests of $commit could not be read."

head=''
while read -r number sha; do
	[[ "$number" =~ ^[0-9]+$ ]] && qpanel_full_sha "$sha" || continue
	# The branch is gone after the merge; GitHub keeps the head under refs/pull.
	git fetch --quiet --no-tags origin "refs/pull/$number/head" < /dev/null ||
		refuse "the head of pull request #$number could not be fetched."
	[ "$(git rev-parse --verify --quiet "$sha^{tree}")" = "$tree" ] || continue
	passed="$(runs "head_sha=$sha")" || refuse "the runs of $sha could not be read."
	if grep -qE "^[0-9]+ $sha " <<< "$passed"; then
		head="$sha"
		break
	fi
done <<< "$pulls"
[ -n "$head" ] ||
	refuse "no pull request merged into main has the tree of $commit on its head with gates.yml passed: tag the commit a pull request left on main."

# 2. The run that tested it. A commit of main is a new commit with the same tree as the one a run saw, so trees are
# compared, never shas.
all=''
for ((page = 1; page <= PAGES; page++)); do
	lines="$(runs "page=$page")" || refuse 'the pull request runs of gates.yml could not be read.'
	[ -n "$lines" ] || break
	all+="$lines"$'\n'
done

history="$(git rev-list --max-count="$DEPTH" "$head")"
for candidate in $history; do
	candidate_tree="$(git rev-parse --verify "$candidate^{tree}")"
	[ "$candidate_tree" = "$tree" ] || qpanel_docs_only "$candidate" "$head" || continue
	while read -r id _ run_tree; do
		if [ "$run_tree" = "$candidate_tree" ] && kept "$id"; then
			echo "coverage_run=$id" >> "${GITHUB_OUTPUT:-/dev/stdout}"
			echo "::notice title=Tested tree::Run $id tested this code on its pull request: no test runs again (ADR-096)."
			exit 0
		fi
	done <<< "$all"
done

refuse 'no pull request run still has the coverage report of this code: it is kept 90 days. Merge a change that is not documentation only and tag that.'

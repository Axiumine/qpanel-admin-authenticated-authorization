#!/usr/bin/env bash
# docs-only — does a change only add or edit Markdown that nothing reads? (ADR-085)
#
# Such a change skips the gates: .github/workflows/gates.yml runs none of its gate steps and codeql.yml no analysis, and in
# a package repository the pre-push hook runs lint/format alone. Documentation is a `*.md` in any folder, added or modified
# as a plain file, except where a gate reads it (qpanel_doc_path). Everything here fails closed: what cannot be proved to be
# documentation, an error included, runs every gate.
#
#   . .githooks/docs-only.sh                 # the pre-push hook
#   qpanel_docs_only <base> <head>           #   the difference between two commits, named by their full shas
#   qpanel_push_docs_only                    #   every ref line git hands a pre-push hook on stdin
#
#   bash .githooks/docs-only.sh ci <file>    # the workflow <file> (gates.yml, codeql.yml): a pull request, against the
#                                            # commit it is merged into, or else against the newest commit of its branch
#                                            # that passed <file>; a push to main, against the latest successful run
#
# Identical in all eight repositories: ./scripts/hooks-drift-check.sh refuses a copy that differs from the root's;
# ./scripts/docs-only-selftest.sh proves the root's.

# git as stored: no replacement object, and nothing of the caller's stdin, which the ref lines of a push arrive on.
qpanel_plain_git() {
	git --no-replace-objects "$@" < /dev/null 2> /dev/null
}

# $1 = a text. A full object name, never a branch, a short name or an option.
qpanel_full_sha() {
	[[ "$1" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]
}

# $1 = a path as git stores it, from the top of the repository; $2 = its status, A or M.
qpanel_doc_path() {
	case "$1" in
		*.md) ;;
		*) return 1 ;;
	esac
	# Folders a gate reads whole. coverage-audit refuses a file under src/ or migrations/ that no coverage glob matches, npm
	# packs sql/ and redis/ and qpanel-db-setup's package test lists the tarball, and what is under test/ is a test's input.
	case "$1" in
		src/* | test/* | migrations/* | sql/* | redis/*) return 1 ;;
	esac
	# The same test again: npm packs every README* and LICENSE* of the root, so a new one changes the list. An edit does not.
	if [ "$2" = A ]; then
		case "${1,,}" in
			*/*) ;;
			readme* | license* | licence*) return 1 ;;
		esac
	fi
}

# $1 = base, $2 = head, full shas of commits of the current folder's repository. Succeeds only when base is an ancestor
# of head, the difference is not empty, and each of its entries is documentation, added or modified, a plain file before
# and after: a deletion, a rename, a symbolic link, a submodule or a change of mode is not.
qpanel_docs_only() {
	local base="${1:-}" head="${2:-}" entry path old new status entries=0 complete=''
	qpanel_full_sha "$base" && qpanel_full_sha "$head" || return 1
	[ "$(qpanel_plain_git cat-file -t "$base")" = commit ] || return 1
	[ "$(qpanel_plain_git cat-file -t "$head")" = commit ] || return 1
	qpanel_plain_git merge-base --is-ancestor "$base" "$head" || return 1

	# `diff-tree` is the plumbing behind `git diff --raw`, which no user setting narrows; --ignore-submodules=none because
	# an `ignore` in .gitmodules hides a submodule from it too. The closing `end` is written only when git succeeded: a
	# listing cut short by an error is not a smaller change.
	while IFS= read -r -d '' entry; do
		if [ "$entry" = end ]; then
			complete=1
			continue
		fi
		IFS= read -r -d '' path || return 1
		# :<old mode> <new mode> <old object> <new object> <status>
		read -r old new _ _ status <<< "$entry"
		case "$old $new $status" in
			':000000 100644 A' | ':100644 100644 M') ;;
			*) return 1 ;;
		esac
		qpanel_doc_path "$path" "$status" || return 1
		entries=$((entries + 1))
	done < <(qpanel_plain_git diff-tree -r --raw --no-renames --ignore-submodules=none -z "$base" "$head" && printf 'end\0')

	[ -n "$complete" ] && [ "$entries" -gt 0 ]
}

# Reads every ref line git hands a pre-push hook on stdin: `<local ref> <local sha> <remote ref> <remote sha>`.
# Succeeds only when there is at least one, and each moves a branch from the commit the remote has to one that differs
# from it in documentation only. A tag, a new branch, a deletion, a line of another shape, a terminal instead of git:
# every gate.
qpanel_push_docs_only() {
	local local_ref='' local_sha='' remote_ref='' remote_sha='' rest='' lines=0 docs=1
	[ ! -t 0 ] || return 1
	while read -r local_ref local_sha remote_ref remote_sha rest || [ -n "$local_ref" ]; do
		lines=$((lines + 1))
		if [ -n "$rest" ] || [[ "$remote_ref" != refs/heads/?* ]] || ! qpanel_docs_only "$remote_sha" "$local_sha"; then
			docs=''
		fi
	done
	[ -n "$docs" ] && [ "$lines" -gt 0 ]
}

# A GET of GitHub's REST API with the job's own token. $@ = what else curl takes, the address among it. The token goes in on
# stdin: an argument shows in the runner host's process list.
qpanel_ci_api() {
	printf 'Authorization: Bearer %s\n' "$GITHUB_TOKEN" |
		curl --fail --silent --show-error --max-time 30 --header @- --header 'Accept: application/vnd.github+json' "$@"
}

# ⚠️ Node reads an answer as bytes, never with an encoding: readFileSync(0, 'utf8') overflows its heap buffer when a pipe
# delivers short reads, as bash's printf makes it do, and node then dies with a segmentation fault (nodejs/node#66341; fixed
# in node 26.14.0).

# The address of this repository in the API; fails when the job did not say where it is or gave no token.
qpanel_ci_repository_url() {
	[ -n "${GITHUB_TOKEN:-}" ] && [ -n "${GITHUB_API_URL:-}" ] && [ -n "${GITHUB_REPOSITORY:-}" ] || return 1
	printf '%s/repos/%s\n' "$GITHUB_API_URL" "$GITHUB_REPOSITORY"
}

# $1 = the file name of a workflow. Prints the head of its latest successful run among the pushes to main: the newest commit
# of main it is known to have passed. Never `github.event.before`: a push whose run failed, was cancelled or is still running
# is not verified, and has to stay inside the difference that is looked at.
qpanel_ci_verified_sha() {
	local workflow="$1" url response sha
	url="$(qpanel_ci_repository_url)" || return 1
	response="$(qpanel_ci_api "$url/actions/workflows/$workflow/runs?branch=main&event=push&status=success&per_page=1")" || return 1
	# The answer is checked again here: a filter of the request that stopped working must not choose the base.
	sha="$(printf '%s' "$response" | node -e '
		const run = JSON.parse(require("node:fs").readFileSync(0).toString()).workflow_runs[0]
		if (run?.event !== "push" || run.head_branch !== "main" || run.conclusion !== "success") process.exit(1)
		process.stdout.write(String(run.head_sha))
	')" || return 1
	qpanel_full_sha "$sha" || return 1
	printf '%s\n' "$sha"
}

# $1 = a commit. Succeeds when code scanning's check `CodeQL` on it passed. A run of codeql.yml succeeds with new alerts too,
# and the empty result a skipped analysis uploads would take them out of the pull request: only a clean commit is a base.
# 57789 is the app that makes that check, the one the ruleset names.
qpanel_ci_codeql_passed() {
	local url response
	url="$(qpanel_ci_repository_url)" || return 1
	response="$(qpanel_ci_api "$url/commits/$1/check-runs?check_name=CodeQL&filter=latest&per_page=100")" || return 1
	printf '%s' "$response" | node -e '
		const checks = JSON.parse(require("node:fs").readFileSync(0).toString()).check_runs
			.filter((check) => check.name === "CodeQL" && check.app?.id === 57789)
		if (checks.length === 0 || !checks.every((check) => check.conclusion === "success")) process.exit(1)
	'
}

# $1 = the file name of a workflow. Prints the newest commit of the pull request's branch that passed it: an ancestor of the
# head (PR_HEAD_SHA) with a successful run for a pull request from this repository's branch PR_HEAD_REF. A commit whose run
# failed, was cancelled or is still running is none, so what it brought stays inside the difference. A fork has no such base.
qpanel_ci_green_head() {
	local workflow="$1" url response sha green=''
	url="$(qpanel_ci_repository_url)" || return 1
	[ -n "${PR_HEAD_REF:-}" ] && [ "${PR_HEAD_REPO:-}" = "$GITHUB_REPOSITORY" ] || return 1
	response="$(qpanel_ci_api --get --data-urlencode "branch=$PR_HEAD_REF" --data 'event=pull_request&status=success&per_page=50' \
		"$url/actions/workflows/$workflow/runs")" || return 1
	while read -r sha; do
		qpanel_full_sha "$sha" && qpanel_plain_git merge-base --is-ancestor "$sha" "${PR_HEAD_SHA:-}" || continue
		green="$sha"
		break
	done < <(printf '%s' "$response" | node -e '
		const { GITHUB_REPOSITORY, PR_HEAD_REF } = process.env
		for (const run of JSON.parse(require("node:fs").readFileSync(0).toString()).workflow_runs) {
			if (run.event !== "pull_request" || run.conclusion !== "success") continue
			if (run.head_branch !== PR_HEAD_REF || run.head_repository?.full_name !== GITHUB_REPOSITORY) continue
			console.log(String(run.head_sha))
		}
	')
	[ -n "$green" ] || return 1
	[ "$workflow" != codeql.yml ] || qpanel_ci_codeql_passed "$green" || return 1
	printf '%s\n' "$green"
}

# Prints the commit of the base branch GitHub merged the pull request into for this run: the first parent of the merge commit
# the job checked out, whose second and last parent has to be the head of the pull request (PR_HEAD_SHA). The difference
# between the two is all the pull request changes. Never `pull_request.base.sha` of the event, which may be behind it.
qpanel_ci_pull_request_base() {
	local line merge='' base='' head='' rest=''
	qpanel_full_sha "${GITHUB_SHA:-}" && qpanel_full_sha "${PR_HEAD_SHA:-}" || return 1
	line="$(qpanel_plain_git rev-list --parents -n 1 "$GITHUB_SHA")" || return 1
	read -r merge base head rest <<< "$line"
	[ "$merge" = "$GITHUB_SHA" ] && [ "$head" = "$PR_HEAD_SHA" ] && [ -z "$rest" ] || return 1
	qpanel_full_sha "$base" || return 1
	printf '%s\n' "$base"
}

# $1 = the file name of the workflow that asks. Succeeds only for a pull request, or a push to main, where everything since a
# verified base is documentation. Says which way it went, in one line. A tag, a release, a schedule and any other
# event: every gate.
qpanel_ci_docs_only() {
	local workflow="$1" base
	case "${GITHUB_EVENT_NAME:-}" in
		pull_request)
			if ! base="$(qpanel_ci_pull_request_base)"; then
				echo 'docs-only: the merge commit of the pull request could not be read, so every gate runs.'
				return 1
			fi
			if qpanel_docs_only "$base" "$GITHUB_SHA"; then
				echo "docs-only: documentation only since $base, the commit this pull request is merged into."
			elif base="$(qpanel_ci_green_head "$workflow")" && qpanel_docs_only "$base" "$PR_HEAD_SHA"; then
				echo "docs-only: documentation only since $base, the newest commit of the branch that passed $workflow."
			else
				echo 'docs-only: more than documentation since the base and since any commit that passed, so every gate runs.'
				return 1
			fi
			;;
		push)
			if [ "${GITHUB_REF:-}" != refs/heads/main ]; then
				echo 'docs-only: a push, but not to main, so every gate runs.'
				return 1
			fi
			if ! base="$(qpanel_ci_verified_sha "$workflow")"; then
				echo 'docs-only: no successful run on main could be read, so every gate runs.'
				return 1
			fi
			if ! qpanel_docs_only "$base" "${GITHUB_SHA:-}"; then
				echo "docs-only: the change since $base, the latest successful run, is not documentation only, so every gate runs."
				return 1
			fi
			echo "docs-only: documentation only since $base, the latest successful run."
			;;
		*)
			echo 'docs-only: neither a pull request nor a push to main, so every gate runs.'
			return 1
			;;
	esac
}

# Run, not sourced.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	set -uo pipefail
	if [ "${1:-}" != ci ] || [[ ! "${2:-}" =~ ^[A-Za-z0-9_-]+\.yml$ ]]; then
		echo 'usage: docs-only.sh ci <workflow file name>' >&2
		exit 2
	fi
	qpanel_ci_docs_only "$2"
fi

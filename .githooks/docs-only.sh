#!/usr/bin/env bash
# docs-only — is a change documentation only? (ADR-032)
#
# In a package repository a documentation-only change skips the gates that type, test or build: the pre-push hook runs
# lint/format alone, and .github/workflows/gates.yml semgrep, trivy and lint/format. Documentation is a root-level `*.md` or a
# `docs/**/*.md`, added or modified as a plain file. Everything here fails closed: what cannot be proved to be
# documentation, an error included, runs every gate.
#
#   . .githooks/docs-only.sh                 # the pre-push hook
#   qpanel_docs_only <base> <head>           #   the difference between two commits, named by their full shas
#   qpanel_push_docs_only                    #   every ref line git hands a pre-push hook on stdin
#
#   bash .githooks/docs-only.sh ci           # gates.yml: a push to main, against the latest successful run
#
# Identical in all eight repositories: ./scripts/hooks-drift-check.sh refuses a copy that differs from the root's. The
# root skips no gate; its copy is the reference, and ./scripts/docs-only-selftest.sh proves it.

# git as stored: no replacement object, and nothing of the caller's stdin, which the ref lines of a push arrive on.
qpanel_plain_git() {
	git --no-replace-objects "$@" < /dev/null 2> /dev/null
}

# $1 = a text. A full object name, never a branch, a short name or an option.
qpanel_full_sha() {
	[[ "$1" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]
}

# $1 = a path as git stores it, from the top of the repository.
qpanel_doc_path() {
	case "$1" in
		docs/*.md) return 0 ;; # in a pattern `*` crosses slashes: this is docs/**/*.md
		*/*) return 1 ;;
		*.md) return 0 ;;
		*) return 1 ;;
	esac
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
		qpanel_doc_path "$path" || return 1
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

# Prints the head of the latest successful run of gates.yml among the pushes to main: the newest commit of main whose
# gates are known to have passed. Never `github.event.before`: a push whose run failed, was cancelled or is still running
# is not verified, and has to stay inside the difference that is looked at.
qpanel_ci_verified_sha() {
	local url response sha
	[ -n "${GITHUB_TOKEN:-}" ] && [ -n "${GITHUB_API_URL:-}" ] && [ -n "${GITHUB_REPOSITORY:-}" ] || return 1
	url="$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/actions/workflows/gates.yml/runs?branch=main&event=push&status=success&per_page=1"
	# The token goes in on stdin: an argument shows in the runner host's process list.
	response="$(printf 'Authorization: Bearer %s\n' "$GITHUB_TOKEN" |
		curl --fail --silent --show-error --max-time 30 --header @- --header 'Accept: application/vnd.github+json' "$url")" ||
		return 1
	# The answer is checked again here: a filter of the request that stopped working must not choose the base.
	sha="$(printf '%s' "$response" | node -e '
		const run = JSON.parse(require("node:fs").readFileSync(0, "utf8")).workflow_runs[0]
		if (run?.event !== "push" || run.head_branch !== "main" || run.conclusion !== "success") process.exit(1)
		process.stdout.write(String(run.head_sha))
	')" || return 1
	qpanel_full_sha "$sha" || return 1
	printf '%s\n' "$sha"
}

# gates.yml: succeeds only for a push to main whose whole difference from the latest verified commit of main is
# documentation. Says which way it went, in one line.
qpanel_ci_docs_only() {
	local base
	if [ "${GITHUB_EVENT_NAME:-}" != push ] || [ "${GITHUB_REF:-}" != refs/heads/main ]; then
		echo 'docs-only: not a push to main, so every gate runs.'
		return 1
	fi
	if ! base="$(qpanel_ci_verified_sha)"; then
		echo 'docs-only: no successful run on main could be read, so every gate runs.'
		return 1
	fi
	if ! qpanel_docs_only "$base" "${GITHUB_SHA:-}"; then
		echo "docs-only: the change since $base, the latest successful run, is not documentation only, so every gate runs."
		return 1
	fi
	echo "docs-only: documentation only since $base, the latest successful run."
}

# Run, not sourced.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	set -uo pipefail
	if [ "${1:-}" != ci ]; then
		echo 'usage: docs-only.sh ci' >&2
		exit 2
	fi
	qpanel_ci_docs_only
fi

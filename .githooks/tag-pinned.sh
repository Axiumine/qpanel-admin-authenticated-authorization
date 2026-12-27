# shellcheck shell=bash
# tag-pinned — no version tag of the product is pushed on a commit the full-app test has not seen (parent ADR-098, ADR-104,
# ADR-106).
#
# The parent's `main` merges a pull request that moves a sub-repo pointer only with its required check `e2e` passed. So:
#   - a service or the web app is tagged only on a commit the parent's `main` pins, or pinned;
#   - the parent is tagged only on a commit of its own `main`.
# Only the first parents of `main` count: a commit inside the branch of a pull request was never tested, its head was.
# `qpanel-common` and `qpanel-db-setup` are tagged before the parent's pull request, so their hooks do not source this.
#
# Sourced by pre-push. Identical in the root, the four services and the web app: ./scripts/hooks-drift-check.sh refuses a
# copy that differs from the root's, and ./scripts/tag-pinned-selftest.sh proves the root's. Everything fails closed: a
# parent that cannot be read blocks the tag.
#
# This hook can be skipped. What cannot is the ruleset of each repository, which refuses a `v*` tag on a commit with no check
# `pinned`; `.github/workflows/pinned.yml` makes that check, with qpanel_pinned_check, and the hook asks it to.
#
# QPANEL_PARENT_URL = another place to read the parent from: the self-test's stand-in. QPANEL_PINNED_TRIES and
# QPANEL_PINNED_WAIT = how many times, and how many seconds apart, the check is looked for (180 and 5: a quarter of an hour,
# since a busy runner may take minutes to start pinned.yml).

# $1 = the address pushed to (pre-push's $2), $2 = the lines git gives pre-push on stdin. Fails when a pushed `v*` tag is on
# a commit that must not be tagged, or the check GitHub asks of it cannot be had; does nothing when no `v*` tag is pushed.
qpanel_tag_pinned() {
	local name="${1%/}" commit
	name="${name%.git}"
	name="${name##*[/:]}"
	qpanel_pinned_check "$1" "$2" || return 1
	for commit in $QPANEL_TAG_COMMITS; do
		qpanel_tag_mark "Axiumine/$name" "$commit" || return 1
	done
}

# $1 = owner/repository, $2 = a commit. Succeeds when GitHub Actions has put a successful check `pinned` on it.
qpanel_tag_marked() {
	local found
	found="$(gh api "repos/$1/commits/$2/check-runs?check_name=pinned&per_page=100" \
		--jq '[.check_runs[] | select(.conclusion == "success" and .app.id == 15368)] | length' 2> /dev/null)" || return 1
	[[ "$found" =~ ^[1-9] ]]
}

# $1 = owner/repository, $2 = a commit. Has pinned.yml put the check on it, unless it is there.
qpanel_tag_mark() {
	local tries
	qpanel_tag_marked "$1" "$2" && return 0
	echo "tag-pinned: asking GitHub to check $2 (pinned.yml of $1)…"
	if ! gh workflow run pinned.yml --repo "$1" --ref main -f "sha=$2" > /dev/null; then
		echo "tag-pinned: BLOCKED — pinned.yml of $1 could not be started (is gh signed in?)." >&2
		return 1
	fi
	for ((tries = 0; tries < ${QPANEL_PINNED_TRIES:-180}; tries++)); do
		sleep "${QPANEL_PINNED_WAIT:-5}"
		qpanel_tag_marked "$1" "$2" && return 0
	done
	echo "tag-pinned: BLOCKED — no check 'pinned' on $2 yet: look at the run of pinned.yml in $1, then push the tag again." >&2
	return 1
}

# The same arguments. Fails when a pushed `v*` tag is on a commit the parent's `main` never had, and leaves the commits it
# let through in QPANEL_TAG_COMMITS; reads nothing when no `v*` tag is pushed.
qpanel_pinned_check() {
	local name="${1%/}" local_ref='' local_sha='' remote_ref='' rest='' tags='' tag sha commit clone had path failed=0
	local parent="${QPANEL_PARENT_URL:-https://github.com/Axiumine/qpanel.git}"
	QPANEL_TAG_COMMITS=''
	name="${name%.git}"
	name="${name##*[/:]}"

	while read -r local_ref local_sha remote_ref rest || [ -n "$local_ref" ]; do
		# A deleted tag comes with an all-zero sha: nothing is tagged.
		if [[ "$remote_ref" == refs/tags/v* && ! "$local_sha" =~ ^0+$ ]]; then
			tags+="${remote_ref#refs/tags/} $local_sha"$'\n'
		fi
		local_ref=''
	done <<< "$2"
	[ -n "$tags" ] || return 0

	clone="$(mktemp -d)" || return 1
	# A hook runs with its repository's GIT_DIR exported, which every git call about the parent would follow.
	if ! (
		unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
		git clone --quiet --bare --filter=blob:none --single-branch --branch main -- "$parent" "$clone"
	); then
		echo "tag-pinned: BLOCKED — the parent could not be read from $parent: no tag goes out unchecked." >&2
		rm -rf "${clone:?}"
		return 1
	fi

	# The commits `main` has had: its own for the parent, the pins of this repository for the others.
	if [ "$name" = qpanel ]; then
		had="$(git --git-dir="$clone" rev-list --first-parent main)" || had=''
	else
		path="BEs/$name"
		[ "$name" != qpanel-admin ] || path=qpanel-admin
		had="$(git --git-dir="$clone" log --first-parent --diff-merges=first-parent --no-renames --raw --no-abbrev --format= \
			main -- "$path" | awk '$2 == "160000" { print $4 }')" || had=''
	fi
	rm -rf "${clone:?}"

	while read -r tag sha; do
		[ -n "$tag" ] || continue
		commit="$(git rev-parse --verify --quiet "$sha^{commit}")" || commit=''
		if [ -z "$commit" ] || ! grep -qxF -- "$commit" <<< "$had"; then
			echo "tag-pinned: BLOCKED — $tag is on ${commit:-$sha}, which Axiumine/qpanel main never had${path:+ at $path}." >&2
			failed=1
		else
			QPANEL_TAG_COMMITS+="$commit "
		fi
	done <<< "$tags"

	if [ "$failed" -ne 0 ]; then
		QPANEL_TAG_COMMITS=''
		echo 'Merge the parent pull request that pins it (its check e2e is required), then push the tag (ADR-104).' >&2
		return 1
	fi
	echo 'tag-pinned: every tagged commit passed the full-app test.'
}

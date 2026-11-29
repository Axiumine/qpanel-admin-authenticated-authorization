#!/usr/bin/env bash
# env-file — which env file a working tree of this repository reads (ADR-029).
#
# A linked worktree (`git worktree add`) holds no ignored file, so it starts with no env file. When it has none of its
# own, the one of the repository's MAIN working tree is read in its place. With a file of its own, and in the main
# working tree, nothing changes. Nothing is copied, linked or created, and no file is opened here: paths are worked
# out and a path is printed, never a line of a file.
#
#   . .githooks/env-file.sh                  # the hooks and qodana.sh
#   qpanel_env_file .env [working tree]      #   always prints a path, which may not exist
#
#   bash .githooks/env-file.sh <working tree>   # a reader that is not a shell (test/support): prints the borrowed
#                                               #   `.env` of that tree, or nothing
#
# Identical in all eight repositories: ./scripts/hooks-drift-check.sh refuses a copy that differs from the root's.

# git, about the repository of the folder it is pointed at and no other: a hook exports GIT_DIR and its siblings,
# which would win over that folder.
qpanel_git() {
	(
		unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
		git "$@" 2> /dev/null
	)
}

# $1 = a folder. Prints it absolute, links resolved.
qpanel_real_dir() {
	(cd -- "$1" 2> /dev/null && pwd -P)
}

# $1 = a working tree. Prints the git directory its repository's worktrees share.
qpanel_common_dir() {
	local common
	common="$(qpanel_git -C "$1" rev-parse --path-format=absolute --git-common-dir)" || return 1
	qpanel_real_dir "$common"
}

# $1 = a working tree. Prints the repository's main working tree when $1 is a linked worktree, and fails otherwise.
#
# `git worktree list` is not asked: for a submodule it names the git directory under the superproject's
# `.git/modules/`, not the checkout. The checkout is what `core.worktree` of that directory says.
qpanel_main_worktree() {
	local tree="$1" own common configured main
	own="$(qpanel_git -C "$tree" rev-parse --absolute-git-dir)" || return 1
	own="$(qpanel_real_dir "$own")" || return 1
	common="$(qpanel_common_dir "$tree")" || return 1
	# The main working tree uses the shared git directory itself; a linked worktree has one of its own below it.
	[ "$own" != "$common" ] || return 1

	configured="$(qpanel_git --git-dir="$common" config --get core.worktree || true)"
	if [ -n "$configured" ]; then
		# Relative to the git directory when it is relative, which is how `git submodule` writes it.
		main="$(cd -- "$common" 2> /dev/null && qpanel_real_dir "$configured")" || return 1
	elif [ "${common##*/}" = '.git' ]; then
		main="${common%/.git}"
	else
		return 1
	fi

	# Only a checkout of this same repository is believed: a core.worktree left behind by a move names somebody else's.
	[ "$(qpanel_common_dir "$main")" = "$common" ] || return 1
	printf '%s\n' "$main"
}

# $1 = the file's name, $2 = a working tree (default: the one of the current folder).
# Prints the file that tree reads: its own (whatever it is, a broken link included); else, in a linked worktree,
# the main working tree's; else its own path, which does not exist.
qpanel_env_file() {
	local name="$1" tree="${2:-}" main
	[ -n "$tree" ] || tree="$(qpanel_git rev-parse --show-toplevel)" || tree="$PWD"
	if [ ! -e "$tree/$name" ] && [ ! -L "$tree/$name" ] &&
		main="$(qpanel_main_worktree "$tree")" && [ -f "$main/$name" ]; then
		printf '%s\n' "$main/$name"
	else
		printf '%s\n' "$tree/$name"
	fi
}

# Run, not sourced.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	set -u
	tree="${1:?usage: env-file.sh <working tree>}"
	file="$(qpanel_env_file .env "$tree")"
	[ "$file" = "$tree/.env" ] || printf '%s\n' "$file"
fi

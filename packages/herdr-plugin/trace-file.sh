#!/bin/sh
set -eu
fail() { printf 'OAK: %s\n' "$1" >&2; exit 1; }
case $0 in */*) plugin_dir=${0%/*} ;; *) plugin_dir=. ;; esac
. "$plugin_dir/oak-path.sh"
case "${1:-}" in
    select) exec "$oak" tui --open-selected-trace ;;
    view)
        if "$oak" tui --open "${OAK_TRACE_FILE:?expected a trace file}"; then
            exit 0
        fi
        printf 'Press Enter to close this pane. '
        read -r _ || :
        exit 1
        ;;
esac

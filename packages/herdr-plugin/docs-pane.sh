#!/bin/sh
# The session docs pane ([[panes]] in herdr-plugin.toml): OAK's terminal view of the markdown files the agent beside
# it wrote. herdr closes the pane when this exits.
fail() {
    printf 'OAK: %s\n' "$1" >&2
    printf 'Press Enter to close this pane. ' >&2
    read -r _ || :
    exit 1
}
case $0 in */*) plugin_dir=${0%/*} ;; *) plugin_dir=. ;; esac
. "$plugin_dir/oak-path.sh"
exec "$oak" docs __pane

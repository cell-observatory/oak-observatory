#!/bin/sh
# OAK's session docs actions (herdr-plugin.toml): `demand` opens the docs pane beside the focused pane (and reopens one
# closed by hand); `link` opens the path selected in copy mode, or the picker of paths on the pane's screen; `click`
# opens the file:// link a Ctrl+click named. OAK reads herdr's context from the environment.
set -eu
fail() {
    printf 'OAK: %s\n' "$1" >&2
    exit 1
}
case ${1:-} in demand | link | click) ;; *) fail "usage: sh docs-action.sh demand|link|click" ;; esac
case $0 in */*) plugin_dir=${0%/*} ;; *) plugin_dir=. ;; esac
. "$plugin_dir/oak-path.sh"
exec "$oak" docs __open --reason "$1"

#!/bin/sh
# herdr runs this on every pane.focused ([[events]] in herdr-plugin.toml). It costs almost nothing when there is
# nothing to do: no interpreter but sh, and no process at all until the focused pane is an agent with no live docs
# pane in its tab. Then OAK's opener decides (core session-docs.ts): it waits a short dwell, reads focus again, takes
# the tab's lock and opens the docs pane beside the agent. It never closes or moves a pane.
ctx=${HERDR_PLUGIN_CONTEXT_JSON:-}
# herdr names the agent only when it detected one in the pane.
case $ctx in *'"focused_pane_agent":"'*) ;; *) exit 0 ;; esac

# A live docs pane in this tab holds its lock: "<pid> open …" (session-docs.ts writeDocsLock). It decides itself
# whether to follow focus, so there is nothing to open.
tab=${ctx#*\"tab_id\":\"}
tab=${tab%%\"*}
case $tab in '' | *[!A-Za-z0-9_.:-]*) tab= ;; esac
lock=${HERDR_PLUGIN_STATE_DIR:-}/docs/$tab.lock
if [ -n "$tab" ] && [ -n "${HERDR_PLUGIN_STATE_DIR:-}" ] && [ -r "$lock" ]; then
    read -r pid state rest < "$lock" || :
    case $pid in '' | *[!0-9]*) pid= ;; esac
    if [ -n "$pid" ] && [ "$state" = open ] && kill -0 "$pid" 2>/dev/null; then exit 0; fi
fi

# Auto-open off: prefs.json holds "docsAutoOpen": false (OAK writes the setting only when it is off). It is in OAK's
# folder in the Claude config folder: oak/, or claude-observatory/, its name before 0.13.0, until OAK renames it.
cfg=${CLAUDE_CONFIG_DIR:-${HOME:-}/.claude}
prefs=$cfg/oak/prefs.json
[ -d "$cfg/oak" ] || [ ! -d "$cfg/claude-observatory" ] || prefs=$cfg/claude-observatory/prefs.json
if [ -r "$prefs" ] && grep -q '"docsAutoOpen"[[:space:]]*:[[:space:]]*false' "$prefs" 2>/dev/null; then exit 0; fi

fail() {
    printf 'OAK: %s\n' "$1" >&2
    exit 1
}
case $0 in */*) plugin_dir=${0%/*} ;; *) plugin_dir=. ;; esac
. "$plugin_dir/oak-path.sh"
exec "$oak" docs __open --reason focus

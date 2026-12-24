# Sourced by the plugin's POSIX scripts: herdr inherits the server's PATH, which may contain only system
# directories, so this adds the usual user and version-manager bin directories and sets $oak to OAK's CLI.
# Do not source shell startup files: these scripts also run over non-login SSH. The caller defines fail().

[ -n "${HOME:-}" ] || fail 'HOME is not set; cannot locate OAK'
PATH=${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}
for dir in \
    "${HOME}/.local/bin" /opt/homebrew/bin /opt/homebrew/sbin /usr/local/bin \
    "${HOME}/.local/node/bin" "${VOLTA_HOME:-${HOME}/.volta}/bin" \
    "${NVM_BIN:-}" "${NVM_DIR:-${HOME}/.nvm}/current/bin" \
    "${FNM_MULTISHELL_PATH:+${FNM_MULTISHELL_PATH}/bin}" \
    "${FNM_DIR:-${XDG_DATA_HOME:-${HOME}/.local/share}/fnm}/aliases/default/bin" \
    "${HOME}/Library/Application Support/fnm/aliases/default/bin" \
    "${HOME}/.fnm/aliases/default/bin"; do
    [ -z "$dir" ] || PATH="$PATH:$dir"
done
# Version-manager installs need their versioned bin directories when no shell
# initialization has selected a version. Preserve an already selected PATH first.
for dir in \
    "${NVM_DIR:-${HOME}/.nvm}"/versions/node/*/bin \
    "${FNM_DIR:-${XDG_DATA_HOME:-${HOME}/.local/share}/fnm}"/node-versions/*/installation/bin \
    "${HOME}/Library/Application Support/fnm"/node-versions/*/installation/bin \
    "${HOME}/.fnm"/node-versions/*/installation/bin; do
    [ ! -d "$dir" ] || PATH="$PATH:$dir"
done
export PATH

if [ -n "${OAK_BIN:-}" ]; then
    oak=$(command -v "$OAK_BIN") || fail 'OAK_BIN does not name an executable'
elif command -v oak >/dev/null 2>&1; then
    oak=$(command -v oak)
elif command -v claude-observatory >/dev/null 2>&1; then
    oak=$(command -v claude-observatory)
else
    fail 'neither oak nor claude-observatory was found on the augmented PATH'
fi


# Run OAK with the Node it was installed with. npm puts a global CLI's link in the directory that holds `node`, and an
# older Node earlier on the server's PATH (a system package in /usr/bin) would otherwise run it, and OAK would refuse
# to start. Follow $oak's links a few hops; the first directory on the way that holds node goes first on PATH.
link=$oak
hops=0
while [ "$hops" -lt 8 ]; do
    dir=${link%/*}
    if [ -x "$dir/node" ]; then
        PATH="$dir:$PATH"
        break
    fi
    next=$(readlink "$link" 2>/dev/null) || break
    case $next in /*) link=$next ;; *) link=$dir/$next ;; esac
    hops=$((hops + 1))
done
export PATH

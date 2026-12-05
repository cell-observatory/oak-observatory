#!/bin/sh
# A Windows OpenSSH login whose shell is cmd.exe (Windows OpenSSH's default), for the fake ssh of the machine tests:
# $1 is the remote home, $2 the command string ssh sends. What cmd.exe does with each command OAK sends, as measured
# on Windows 11 with OpenSSH 9.5:
# - `sh -s`: 'sh' is not recognized, exit 1;
# - the PowerShell probe (`powershell.exe … -EncodedCommand`, UTF-16LE): its answer, from a host with Node
#   (FAKE_WIN_NODE, `v24.22.3` unless set) and herdr (FAKE_WIN_HERDR, none unless set; on PATH unless
#   FAKE_WIN_HERDR_ON_PATH is 0);
# - the Node bootstrap: run by node with npm's global prefix (%APPDATA%\npm) on PATH;
# - anything else: cmd's refusal of its first word, exit 255 for `{` (OAK's POSIX command) and 1 otherwise.
# cmd reads no stdin for a command it refuses; ssh still takes what the caller sends, so this does too.
home=$1; command=$2
case "$command" in
  'sh -s')
    cat >/dev/null
    printf "'sh' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n" >&2
    exit 1 ;;
  'powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand '*)
    script=$(printf '%s' "${command##* }" | "$NODE_DIR/node" -e "process.stdout.write(Buffer.from(require('fs').readFileSync(0, 'utf8'), 'base64').toString('utf16le'))")
    case "$script" in *"WriteLine('oak-remote-output-ready:1')"*) ;; *) echo 'not the probe' >&2; exit 1 ;; esac
    [ -n "${PROBE_LOG:-}" ] && echo probe >> "$PROBE_LOG"
    printf '\r\noak-remote-output-ready:1\r\noak-windows:AMD64\r\noak-node:%s\r\noak-herdr:%s\r\noak-herdr-on-path:%s\r\n' "${FAKE_WIN_NODE-v24.22.3}" "${FAKE_WIN_HERDR-}" "${FAKE_WIN_HERDR_ON_PATH-1}"
    exit 0 ;;
  'node -e "eval('*)
    cd "$home" || exit 1
    exec /usr/bin/env -i HOME="$home" USERPROFILE="$home" APPDATA="$home/AppData/Roaming" PATH="$home/AppData/Roaming/npm:$NODE_DIR:/usr/bin:/bin" /bin/sh -c "$command" ;;
esac
cat >/dev/null
first=${command%% *}
printf "'%s' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n" "$first" >&2
[ "$first" = '{' ] && exit 255
exit 1

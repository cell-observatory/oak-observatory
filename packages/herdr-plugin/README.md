# OAK's herdr plugin

One action — **Open in OAK** — so herdr's own action list and keymap can reach the OAK
observatory for the pane you are looking at; the **session docs pane**, which shows the markdown
files an agent's session wrote beside that agent's pane; and one startup hook that restarts the
system monitor in the `home` workspace's `btop` tab whenever herdr's server starts, and closes
what a restart leaves of a docs pane.

`ensureHerdr()` (`oak doctor --fix`, `oak update`, both installers) links this directory with
`herdr plugin link <absolute path>`, which registers it for the current user with or without a
running herdr server. Nothing here is installed from GitHub, so herdr runs no build commands.
herdr 0.9.5 reads a linked plugin's manifest from disk as it changes, so a changed manifest needs no
new link. The CLI build stages this directory beside its bundle by renaming each file into place,
the manifest last, so a running herdr never reads a half-written one.

```bash
herdr plugin list                                 # oak.observatory should be listed and enabled
herdr plugin action list --plugin oak.observatory
herdr plugin action invoke oak.observatory.open-in-oak
```

On Windows, invoke `oak.observatory.open-in-oak-windows` instead. Both actions have the
title **Open in OAK** and declare their supported platforms.

## What it does

The wrapper resolves the native agent session from `HERDR_PLUGIN_CONTEXT_JSON` when supplied
(`agent_session.value`, `agent_session_id`, or `session_id`, at the top level or inside
`focused_pane`/`pane`). Herdr 0.9.1 normally supplies just `focused_pane_id`: the wrapper then
uses `HERDR_PANE_ID` or that context field to run `herdr pane get <id>` and read
`result.pane.agent_session.value`. It prefers `HERDR_BIN_PATH` over searching for herdr and
inherits `HERDR_SOCKET_PATH`, so the lookup reaches the server that invoked the action.
Only valid OAK session IDs are accepted; path references and unrelated context text are ignored.

It invokes `oak focus --session <id> --tab observatory`, falling back to the CLI name
`claude-observatory` when `oak` is absent. The current CLI calls its conversation view
`observatory`; `conversation` is not an accepted focus tab. `OAK_BIN` can explicitly select
an executable. Start `oak tui` first; the local `oak server` focus endpoint routes the request
and never owns the agent terminal.

On Linux and macOS, `open-in-oak.sh` runs under POSIX `sh` and extends the inherited `PATH` with:

- `$HOME/.local/bin`, `/opt/homebrew/bin`, `/opt/homebrew/sbin`, `/usr/local/bin`,
  and `$HOME/.local/node/bin`;
- Volta's bin directory, nvm's current/versioned bin directories, and fnm's default/versioned
  installation directories (including macOS's `Library/Application Support/fnm`);
- custom locations supplied by `VOLTA_HOME`, `NVM_DIR`, `NVM_BIN`, `FNM_DIR`,
  `FNM_MULTISHELL_PATH`, and `XDG_DATA_HOME`.

This works when a server started over non-login SSH inherits only system directories. It
does not source login scripts. Python 3 parses JSON, as in herdr's POSIX agent hooks. There is
no Node-based plugin launcher; an npm-installed OAK CLI still needs its own Node runtime. The
scripts follow the CLI's links and put the first directory on the way that holds `node` (npm's
global bin directory, where it installed OAK) at the front of `PATH`, so an older system Node
earlier on the server's `PATH` does not run OAK.

Windows uses `open-in-oak.cmd` to find the system PowerShell by absolute path, then runs
`open-in-oak.ps1`. That script parses JSON natively and extends `PATH` with local OAK, npm,
Node, nvm, fnm, and Volta locations. It supports `.cmd` CLI shims. Windows runtime behavior
must be validated on Windows; the standalone regression tests exercise the POSIX wrapper.

Missing executables, missing session IDs, and failed pane lookups produce a one-line `OAK:`
diagnostic on stderr and a nonzero exit. OAK's own output and exit status pass through.
Inspect failures with `herdr plugin log list`.

## Session docs pane

Linux and macOS. The pane lists the `.md` and `.markdown` files that the focused agent's session
wrote on this machine: the edits OAK captured, and file-editing tool calls in the session's
transcript that succeeded. Newest first. Files the session only read, edits that failed, files
written only by shell commands, rows synced from other machines, and files that no longer exist
are not listed. Enter shows a file with markdown styling; any other text file opened from a link
shows as plain text.

**When it opens.** On its own when an agent pane takes focus and all of these hold: its session
has written markdown, the pane is at least 120 columns wide and not zoomed (the split is always
half the agent pane, so each half gets at least 60), no docs pane is open in that tab, focus
stays on the pane for 250 ms, and the docs pane was not closed by hand beside it. It also opens
when the focused agent's session writes its first markdown file (OAK's capture hook starts the
same opener). It splits to the right of the agent pane and leaves focus on the agent.

- `oak docs auto-open off` stops it opening on its own; `oak docs auto-open on` restores it.
- The herdr action **Show session docs** (`oak.observatory.docs`) opens it on demand, or focuses
  the open one. It also clears a hand close for that agent pane.
- `oak docs --pane <herdr pane id>` (or `--session <id>`, with `--json`) prints the same list.

**Following focus.** There is at most one docs pane per tab. When focus moves to another agent
pane whose session wrote markdown, the docs pane follows it if it sits beside that pane;
otherwise it closes and opens again beside the newly focused agent. Focus on anything else
closes it, except while its editor runs: the decision waits for the editor to exit. herdr has
one focused pane per server, so with several clients attached, focus changes from any of them
count.

**Closing.** Ctrl+Q, or herdr's own close-pane key. A docs pane that closes any way other than
following focus counts as closed by hand: it does not open again beside that agent pane until
**Show session docs** runs.

**Keys.** In the list: type to filter, Up and Down to choose, Enter to read, Esc to clear the
filter, Tab back to the file, Ctrl+E to edit. In a file: `j` `k`, space and `b`, `g` `G` to
scroll; `n` and `p` (or `]` and `[`) for the next and previous file; `e` to edit; `q` back to the
list. The pane reloads a file that changes on disk and keeps its scroll position.

**Editing.** `e` runs a terminal editor in the pane: OAK's editor setting when it names a
terminal editor, then `$VISUAL`, then `$EDITOR`, then the first of nvim, vim, vi and nano on
`PATH`. Editors of the vi family open at the line shown. OAK does not lock the file: if the agent
writes it while you edit, your editor's own changed-on-disk warning is the guard.

**Opening a path from the agent's output.** Press `prefix+f`:

- With a selection made in herdr's copy mode, it opens the selected path. Press the prefix, then
  `[` to enter copy mode; move to the path (`/` searches); press `v`; extend the selection over
  the path; press `prefix+f`. Copy mode stays on afterwards; `q` leaves it. The path is resolved
  against the agent pane's working directory and may end in `:line` or `:line:col`.
- Without a selection, it shows a picker of the file paths on the agent pane's screen, from the
  bottom up, followed by the session's markdown files. Type to filter, Enter to open, Esc to
  cancel.

A mouse selection cannot be used: herdr 0.9.5 copies it to the clipboard and does not pass it to
plugins. `oak doctor --fix` and the installers bind `prefix+f` in herdr's `config.toml` when
herdr and your own bindings leave it free, then reload herdr's config. They add it once: a
`config.toml.oak-docs-key` file beside the config records it, so a binding you remove stays removed
(delete that file to have it added again). Otherwise they leave the file as it is and say so; bind
`oak.observatory.docs-link` to a free key yourself:

```toml
[[keys.command]]
key = "prefix+f"
type = "plugin_action"
command = "oak.observatory.docs-link"
```

**Ctrl+click.** A `file://` hyperlink (OSC 8) that a program prints opens in the docs pane
(`[[link_handlers]]`); herdr keeps opening `http` and `https` links itself. This works only where
a program prints file paths as such links. Whether Claude Code or Codex do inside herdr has not
been established; where they do not, use `prefix+f`.

**Cost.** herdr runs `docs-focus.sh` on every focus change. It starts no process but `sh` when
the focused pane is not an agent, when the tab already has a live docs pane, or when auto-open
is off. For an agent pane it starts `oak docs __open`, which has its own small bundle and reads
OAK's index read-only; it remembers sessions that wrote no markdown until their transcripts
change.

**State.** `$HERDR_PLUGIN_STATE_DIR/docs/` holds one lock per tab (`<tab>.lock`, which the focus
hook reads in `sh`), requests for an open pane, the hand-close marks (`closed/`) and the cache of
sessions without markdown (`no-md/`).

Not available in the VS Code or JetBrains extensions, or on Windows.

## Startup hook

herdr runs each `[[startup]]` command once per server start, after it has restored the saved
session, with `HERDR_SOCKET_PATH` and `HERDR_BIN_PATH` in the environment and this directory as the
working directory. herdr 0.9.1 restores the monitor's pane as a plain shell, so after a reboot the
monitor is gone. `herdr-startup.py` starts it again before any OAK runs, by the rules OAK's
terminal app applies on every refresh (`packages/core/src/herdr-tabs.ts`):

- The monitor runs in the pane OAK labelled `btop` (herdr keeps pane labels across restarts), in the
  first tab labelled `btop` of the workspace labelled `home`, or of the first workspace when none
  is, whose monitor pane holds no agent. Any other pane in that tab, such as one split off beside
  the monitor, belongs to the person.
- The monitor's command line is typed only into that pane while its shell holds the terminal's
  foreground with no command running, as `pane.process_info` reports it; the hook waits up to 30
  seconds for a shell that is still starting. It never types into anything else.

For the monitor the hook restarts only: it never creates, renames, labels or closes anything. A missing `btop` tab,
one an agent has taken over, or one from before OAK labelled the monitor's pane is left to OAK's
terminal app. The command line runs btop, else bpytop or htop, resolved in that pane's own shell. It
is POSIX shell syntax, so the hook declares Linux and macOS only and leaves any other shell alone.
It needs `python3`, like herdr's POSIX agent hooks, and speaks herdr's socket directly, so it works
with the minimal `PATH` a server started over SSH has. Failures print one `OAK:` line; see them
with `herdr plugin log list`.

herdr restores a session docs pane as a plain shell, no longer the plugin's. The hook closes a
pane only when all of these hold: its label is `OAK docs`, its working directory is this plugin's
directory, and its process is a shell at its prompt with nothing else running. It then removes
the docs pane's locks, requests and hand-close marks, which name panes from before the restart.

## Manifest notes

- `contexts = ["pane"]` puts the action on a focused pane.
- `[[events]] on = "pane.focused"` runs `docs-focus.sh`; `[[panes]] id = "docs"` is the docs pane,
  which the openers place with `plugin.pane.open`; `[[link_handlers]]` sends `file://` links to
  the `docs-click` action. Each declares Linux and macOS only.
- herdr runs `command` as an **argv array with no shell**, and does not substitute anything into it.
  The pane identity arrives in the environment instead (`HERDR_PANE_ID`,
  `HERDR_PLUGIN_CONTEXT_JSON`), which the wrappers read. Herdr sets the working directory to
  `HERDR_PLUGIN_ROOT`, so relative script filenames work without argument templates.
- Action-level `platforms` select the POSIX and Windows commands. Herdr rejects duplicate action
  IDs even on different platforms, hence the separate Windows action ID.
- `min_herdr_version` matches the pin in `herdr.lock`; herdr refuses to link a plugin whose minimum
  is newer than the binary, and `ensureHerdr()` never leaves an older one installed.

## Standalone regression tests

From the repository root, run `node --test packages/core/test/herdr-plugin.test.js`.
The tests launch the actual wrapper through `env -i PATH=/usr/bin:/bin HOME=<temp-home>`
with fake CLIs in that temporary home's installation directories. They verify argv, context
and pane lookup, executable discovery, and stderr/exit failures without opening a herdr socket
or writing to your real home directory. Discovery cases that require a missing global CLI skip
when one is installed in the searched system directories. The startup-hook tests run
`herdr-startup.py` the same way against a scripted herdr socket in a temporary directory, and
check that its launch line and its reading of a pane match OAK's reconciler; those need the core
built first (`npm run build`). Node is only the test runner; if a sandbox blocks its test-runner
IPC, use `node --test --test-isolation=none` with the same file.

# OAK's herdr plugin

One action — **Open in OAK** — so herdr's own action list and keymap can reach the OAK
observatory for the pane you are looking at; on Linux and macOS, the **session docs pane**, which
shows the markdown files an agent's session wrote beside that agent's pane, and the **trace file
viewer**, which opens an exported trace read-only; and one startup hook that restarts the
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

Linux and macOS. The list (`+` at the right end of the tab bar) holds the files the session wrote on this machine, including
Markdown generated through shell commands and scripts in Claude and Codex. OAK checks write targets, then searches each
command’s working folder, the latest command’s first. In a git repository, git names the changed, new and ignored files
under it at any depth, and OAK searches the ignored folders, where generated output often goes; elsewhere it searches six
folders deep. A file must have changed between one second before the call and two seconds after its last result. The
search skips unchanged tracked files, dependency, build, cache and editor folders, and symlinked folders. It leaves out
the filesystem root, the home folder and, outside a repository, any folder that holds the session’s workspace, as too
broad to search. The pane flags a partial listing if the search reaches its budget or its depth. It also includes successful file
reads and local file links in conversation messages.
Read-only and cited files are marked `(read)`. Entries appear newest first. The list includes
only existing regular files. Markdown has syntax styling, other text displays as plain text,
and images are drawn (below). Missing, unreadable, binary and oversized previews explain
why they cannot be shown. The pane checks the 1 MiB limit before reading the file.

**When it opens.** On its own when an agent pane takes focus and all of these hold: its session
has written markdown, the pane is at least 120 columns wide and not zoomed (the split is always
half the agent pane, so each half gets at least 60), no docs pane is open in that tab, focus
stays on the pane for 250 ms, and the docs pane was not closed by hand beside it. It also opens
when OAK's capture hook records the focused agent's first Markdown tool write. It splits to the right of the agent pane and leaves focus on the agent.

- `oak docs auto-open off` stops it opening on its own; `oak docs auto-open on` restores it.
- The herdr action **Show session docs** (`oak.observatory.docs`) opens it on demand, or focuses
  the open one. It also clears a hand close for that agent pane.
- `oak docs --pane <herdr pane id>` (or `--session <id>`) prints the session files. Add `--json`
  for each file's `kind` (`markdown`, `image` or `file`) and `access` (`written` or `read`).
  `--json` also lists the session's subagents (`subagents`: Claude Code's and Codex's, with a
  Codex subagent's own subagents after it) and a Codex session's saved side chats (`sideChats`),
  each with its title, status (`running`, `done`, `failed` or `stopped`) and transcript file.
  The pane lists them too (below).
- From inside the agent’s herdr pane, `oak docs open <path>[:L[-M]]` opens or selects a file
  tab beside the agent and leaves focus on the agent.

**Following focus.** There is at most one docs pane per tab. When focus moves to another agent
pane whose session wrote markdown, the docs pane follows it if it sits beside that pane;
otherwise it closes and opens again beside the newly focused agent. Focus on anything else
closes it, except while its editor runs: the decision waits for the editor to exit. herdr has
one focused pane per server, so with several clients attached, focus changes from any of them
count.

**Hiding and closing.** The `›` at the right end of the tab bar, or `>` from a document, hides the
pane to a rail: herdr narrows it as far as it allows, a tenth of the width it shares with the
agent, and the rail shows `‹` and the open tabs' names. `‹`, a tab's name, `<`, or a file opened from a link or
`oak docs open` widens it back to its width, on the tab named. Where herdr cannot narrow it (the
agent zoomed over it), the pane closes instead, and the next docs pane for that session opens the
tabs it had, once; a pane that ends while on the rail keeps them the same way. herdr's own
close-pane key closes it without keeping them. A docs pane that closes any way other than
following focus, or ends while on the rail, counts as closed by hand: it does not open again
beside that agent pane until **Show session docs**, a file link or `oak docs open` opens it.
Ctrl+Q is not a docs pane key: OAK takes it to quit.

**Updates.** A docs pane runs the OAK it started with. When `oak update` (or a rebuild) replaces
OAK's files, the pane starts the new version in its place, beside the same agent, within a few
seconds of the files settling: once the new version's terminal app loads (`oak docs __pane --check`),
and not while its editor, a save prompt, the file picker, a trace build or a paste is under way, and
opens the tabs it had. A new version that does not start is named in the pane, which keeps running
the version it has.

**Tabs and keys.** The tab bar is laid out as Codex's sidebar's: files and diffs open in tabs
from its left, the active one shaded, and `+` and `›` sit at its right end. Opening the same file
again selects its existing tab. Ctrl+Page Up and Ctrl+Page Down switch tabs, and Right advances.
Ctrl+W or the tab’s × closes it.
The list, which `+` shows, cannot be closed. It is headed *Open in sidebar*, with the session the
pane follows; each file shows its name and then its folder, dimmed, each section's heading gives
its count, and the selected row is a bar across the pane. Type to filter, Up and Down to choose,
Enter to open, Esc to clear the filter, Tab back to the last preview, and Ctrl+E to edit.

- In a file, `j`/`k`, Space/`b` and `g`/`G` scroll. `n`/`p` or `]`/`[` open the next or
  previous file in the chooser. `e` edits and `q` returns to the chooser.
- Ctrl+F finds text within a preview. Enter or Down advances; Up or Shift+F3 goes back.
  Esc closes search. The file header shows the path and `c` copies its absolute form through
  herdr’s OSC 52 clipboard handling.
- Ctrl+D opens the working tree diff, including staged, unstaged and untracked files. From a
  file tab, `d` opens the diff for that file. The active preview refreshes when its contents
  change.
- Click a tab, its ×, `+`, `›` or a row in the list; on the rail, `‹` or a tab's name. The wheel switches tabs over the tab bar and scrolls
  over the content. Pointer motion highlights controls in clients that forward motion reports.
- Use herdr’s split divider or `prefix+r` to resize. To give the agent the whole width, focus it
  and use herdr’s `prefix+z` to zoom it over the docs pane; press it again to restore the split.
- Codex’s list keys work in the chooser where typing does not take them: Ctrl+K and Ctrl+P up,
  Ctrl+N down, Ctrl+F a page down, Home and End. In a preview, Ctrl+U scrolls half a page up and
  F3 opens find. Codex’s other keys for these actions stay OAK’s: Ctrl+F finds, Ctrl+D opens the
  diff, `/` returns to the chooser, Ctrl+C closes the pane, and Ctrl+B is herdr’s default prefix.
- Drag over a document's text to select it; letting go copies it, and a right-click copies it again. Shift+arrows
  start or extend a selection and Esc clears it. With a selection, Ctrl+C copies it instead of closing the pane. A
  markdown or text file copies its source lines (its marks and tabs included, wrapped rows joined); a diff, transcript
  or trace copies its rows as shown.

**Subagents and side chats.** Below the files, the chooser lists the session’s subagents
(Claude Code’s and Codex’s) under **Subagents** and a Codex session’s saved side chats under
**Side chats**. Each row shows Codex’s status mark and word: `●` running, `○` done or stopped,
`!` failed. A Codex subagent’s own subagents are indented under it, and running subagents come
first. The filter matches their titles.

- Enter or a click opens one in a tab with its transcript, drawn as the Observatory draws a
  conversation: prompts boxed, replies as Markdown, each tool call with its result. A
  subagent’s spawn prompt is boxed as `From <parent>` (its parent subagent, or the session’s
  agent) instead of `You`. The tab reads the last 50 turns.
- The tab shows what the agent appends. Scrolled to the end (`G` or End), it stays at the end
  as rows arrive; scrolled up, it stays put. Statuses are read again every two seconds, in the
  list and in the tab’s header.
- `j`/`k`, Space/`b`, `g`/`G`, Ctrl+F and `q` work as in a file. `n`/`p` open the next or
  previous subagent or side chat.
- Side chats are read-only: the pane does not start or continue them.

**Tracelet and traces.** First in the chooser is **Tracelet**, listed when this machine holds the
session's tracelet or transcript, and labelled `copy from <machine>` for a copy `oak sync fetch`
brought. The Git rows (below) and then the files follow, and the cursor starts on the newest file. Enter or a click
opens the session's tracelet in a tab, read-only, as `oak tracelet` shows it.

- Its five sections follow one another under their headings: Activity, Edits, Logs, File versions
  and Sync, each entry on one line, its time first, oldest first. A section that holds more than the
  newest 200 says how many older ones it left out. Sync says whether the tracelet is this machine's
  own or a copy `oak sync` fetched, and from which machine. Headings, not a second row of tabs: the
  pane's one tab bar holds its documents, and Ctrl+F finds a word in every section at once.
- The CLI reads it, `oak tracelet --session <id> --json`, in a child process, never on the pane's
  input path, and again every 2 seconds while the tab is shown; folded, behind another tab or the
  picker, it is not read. The header says when it was read.
- `j`/`k`, Space/`b`, `g`/`G`, Ctrl+F and `q` work as in a file. `t` opens the session's trace,
  `x` exports the trace and `o` shows the tracelet's folder, as from the trace.

The trace is rendered read-only as `oak open` renders an exported trace.

- The CLI builds it, `oak open --session <id> --json`, in a child process, never on the pane's
  input path. A large session takes seconds: the tab says it is building, keys keep working, and
  the header says when it was built. It is built again when opened from the tracelet and on `r`.
- `j`/`k`, Space/`b` and `g`/`G` move a cursor over its lines; Enter on an edit shows its diff
  read-only, and Esc goes back. `v` switches to the trace document's JSON (`oak open --raw`) and
  back. `x` exports it with the terminal palette's preview, then asks for the file: Enter saves,
  Esc cancels. `o` shows the path of the tracelet's folder and opens it in a file manager where there is one.
- A trace file opens in the same view, labelled as read from a file, through `oak open <file> --json`
  and its 64 MiB limit. The pane tells one by a `.json` file's first 4 KiB, where `oak export`
  writes `"format": "oak-trace"` first; a file of 1 MiB or less whose keys are in another order
  counts when its top level holds that and a `formatVersion` number. `oak docs open <path>`, a
  selection and the picker open one by path.
  `n`/`p` step through the chooser's files from it, as from a file.
- Any other `.json` file is pretty-printed, or shown as written when it does not parse or would
  come out larger than 4 MiB.
- A trace's text is drawn as plain text, without terminal control sequences, C1 controls or
  bidirectional controls, in the raw JSON too. Nothing it names is opened, followed or edited,
  and it offers no keep, undo, comment or send. The **Open trace file** action keeps its own
  pane, which draws the same viewer.

**Git and GitHub.** When the session's folder is in a Git work tree, five rows follow **Tracelet**
under **Git** and the branch's name, each label carrying its live status: **Changes** (staged,
modified and untracked files, ahead and behind), **Commits & edits** (the branch's commits since the
session started, and the session's files with their Git state), **Worktrees**, **CI** (GitHub
Actions runs in progress and failed) and **PRs** (open pull requests and failing checks). Outside a
work tree there are none.

- Enter opens a row's tab, a list with a cursor (`j`/`k`, Space/`b`, `g`/`G`). Enter on a file opens
  its working-tree diff; on a commit, its patch; on a run, its jobs and the last 40 lines of a failed
  step's log; on a pull request, its checks, review state, mergeability and description. Esc goes
  back to the list. `w` opens the item's GitHub page in the browser (with no display, the link goes
  to the clipboard), and `r` reads the tab again.
- The pane only reads. Git runs with `--no-optional-locks` (and `diff.autoRefreshIndex=false` for
  diffs), so it never takes `index.lock` while an agent commits: every 2 seconds while the list or a
  Git tab is shown, every 10 on the rail. CI and PRs are read with `gh` about every 30 seconds (10
  while a run is in progress) while their row or tab is shown. A missing or signed-out `gh`, or a
  remote not on GitHub, is one line in those two rows; `gh` never prompts.

**Markdown.** The pane reads Markdown as CommonMark with GitHub's tables, task lists,
strikethrough and autolinks, plus footnotes.

- Headings use bold, underline or italics without the leading marks. Lists are numbered or bulleted with `•`, nest, and hang wrapped
  lines under their text; an item that wraps is followed by a blank row. Task items show ☐ and ☑.
  Quotes use dim text and one vertical bar per level, including on wrapped lines. Code blocks keep
  their syntax colours without the fences. Footnotes are numbered where cited and drawn where defined.
- Inline HTML supports bold, italics, underline, strikethrough, code, keyboard input, subscripts,
  superscripts, line breaks and links. Other tags and HTML blocks stay visible as text.
- Tables fit the pane: numbers align right under a heavy header rule, cells wrap at word
  boundaries, a path column wraps before a prose column is squeezed, and a table that would not
  read as a grid is shown as one record per row.
- Web and file links show their labels. Ctrl+click a web link to open it in herdr. A click on a
  local file link, or on a cited range such as `src/parse.ts:10-20` or `notes.md#L3-L5` in prose,
  opens it in the pane at those lines. Links are also OSC 8 hyperlinks.
- With colour off, emphasis, code spans and fences keep their markers, so the page still reads.

**Images, diagrams and math.** The pane draws more than styled text:

- An image file (PNG, JPEG, GIF, WebP) is drawn scaled to the pane, never above its own size, under a
  line naming it with its format and size. A large JPEG is read from its DC coefficients, an
  eighth of its size, when that covers the pane or decoding it whole would take too much memory,
  so a 48-megapixel photo previews without being decoded whole. WebP, lossy or lossless, is decoded
  with libwebp built to WebAssembly.
- A local `![alt](path)` image in markdown is drawn in place, at most 768 pixels across (480 for a
  landscape image, 400 for others) and 400 down, as Codex draws them. The path is read relative to
  the document; `file:` URLs work. An image on a line with other text is named in the text and
  drawn below the line. A remote image shows its alt text and URL and is never fetched.
- A fenced `mermaid` block holding a flowchart (`flowchart` or `graph`, any direction) is drawn as
  a text diagram. Nodes are laid out in ranks, several side by side, and an edge that spans ranks
  runs beside the boxes it passes. Labels wrap inside their boxes at word boundaries and are never
  cut; `<br>` line breaks are kept, and edge labels sit on their edges. Edges may be solid or
  dashed, with an arrow at either end, both (`<-->`) or neither. A `subgraph … end` block is drawn
  as a frame with its title. Round, circle, hexagon, database, parallelogram and flag shapes each
  have their own corners or mark. `classDef`, `class`, `style`, `linkStyle` and `click` lines are
  ignored. A left-to-right diagram that does not fit the pane's width is drawn top to bottom under
  a line that says so. Other diagram types, nested subgraphs, and diagrams too wide for the pane
  even top to bottom stay code blocks, under a line that says why.
- TeX math in `$…$`, `\(…\)`, `$$…$$` and `\[…\]` is drawn in Unicode: Greek letters, sub- and
  superscripts, fractions (stacked in display math), roots, `\mathbb`, accents including
  `\widetilde`, and labelled `\underbrace`. A `$` in prose stays text, by Codex's rule: an opening
  `$` must not be followed by a space, `(` or `{`, a closing one not by a letter or digit, and a
  span that starts with a digit and holds no operator, or is all capitals (`$5 and $10`,
  `$USD$`), is not math. Code spans and link addresses are never math. Environments such as
  `pmatrix` and `aligned`, and anything else outside this set, stay as written.

Images use the kitty graphics protocol, which herdr 0.9.5 draws in an outer terminal that
supports it; `[terminal] kitty_graphics = false` in herdr's config turns it off. The pane asks the terminal when it starts and after its editor exits. Until an
answer comes, with graphics off, or without colour, an image shows as `[image: name, W×H]`.
herdr answers that question for the outer terminal, so the pane cannot tell when the outer
terminal does not draw images.

**Editing.** `e` runs a terminal editor in the pane: OAK's editor setting when it names a
terminal editor, then `$VISUAL`, then `$EDITOR`, then the first of nvim, vim, vi and nano on
`PATH`. Editors of the vi family open at the line shown. OAK does not lock the file: if the agent
writes it while you edit, your editor's own changed-on-disk warning is the guard.

**Opening a path from the agent's output.** Press `prefix+f`:

- With a selection made in herdr's copy mode, it opens the selected path. Press the prefix, then
  `[` to enter copy mode; move to the path (`/` searches); press `v`; extend the selection over
  the path; press `prefix+f`. Copy mode stays on afterwards; `q` leaves it. The path is resolved
  against the agent pane's working directory. Use `:L`, `:L-M`, `:L:C` or `#L10-L20` to
  jump to a line and highlight the cited range.
- Without a selection, it shows a picker of the file paths on the agent pane's screen, from the
  bottom up, followed by the session's files. Type to filter, Enter to open, Esc to
  cancel.

The terminal app's herdr tab names the key on its key row (`ctrl+b f OAK docs`) and in the status after herdr's
prefix (`f OAK docs`), as herdr's config binds it, and leaves it out when the config does not bind it.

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
(`[[link_handlers]]`), with the same cited line syntax. herdr keeps opening `http` and `https` links itself. This works only where
a program prints file paths as such links. Whether Claude Code or Codex do inside herdr has not
been established; where they do not, use `prefix+f`.

**Cost.** herdr runs `docs-focus.sh` on every focus change. It starts no process but `sh` when
the focused pane is not an agent, when the tab already has a live docs pane, or when auto-open
is off. It reads that setting from `oak/prefs.json` in the Claude config folder (`$CLAUDE_CONFIG_DIR`, or
`~/.claude`), or from `claude-observatory/prefs.json`, the folder's name before OAK 0.13.0, while only that
folder is there. For an agent pane it starts `oak docs __open`, which has its own small bundle and reads
OAK's index read-only. It reuses shell discoveries from the pane or `oak docs` while the
transcript and edit log are unchanged. For a session with only shell-written Markdown, run
`oak docs --session <id>` or use **Show session docs** to discover files before focus auto-open
can use them.

**State.** `$HERDR_PLUGIN_STATE_DIR/docs/` holds one lock per tab (`<tab>.lock`, which the focus
hook reads in `sh`), requests for an open pane, the hand-close marks (`closed/`) and the cache of
sessions without markdown (`no-md/`) or with inferred shell writes (`discovery-v2/`).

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

package com.cellobservatory.observatory.core

import com.cellobservatory.observatory.settings.ObservatorySettings
import java.nio.file.Path
import java.nio.file.Paths

/**
 * Single source of truth for Claude paths — mirrors core's paths.ts/session.ts exactly.
 * Everything lives under CLAUDE_CONFIG_DIR (settings override first, then the env var Claude Code
 * itself honors), defaulting to ~/.claude — devcontainers relocate it onto a persistent volume.
 */
object ClaudePaths {
    /**
     * Test seam: unit tests point the whole path layer at a temp dir without an IDE application.
     *
     * Assigning it drops [rootCache], because the store root is derived from this and cached for a
     * second: without that, a test that redirected the seam and then wrote its fixture could create
     * the session directory under the PREVIOUS test's root and write `log.jsonl` under its own, one
     * cache expiry apart. That failed as `NoSuchFileException` in whichever test happened to run
     * second — a cross-test order dependency, invisible when the test was run alone.
     */
    @Volatile
    var configDirOverride: Path? = null
        set(value) {
            field = value
            forgetRoot()
        }

    fun configDir(): Path {
        configDirOverride?.let { return it }
        // runCatching: the settings service needs a running Application — absent in unit tests
        // and during very early startup; fall back to the env var Claude Code itself honors.
        val fromSettings = runCatching { ObservatorySettings.instance.state.configDir }.getOrNull()
        if (!fromSettings.isNullOrBlank()) return Paths.get(fromSettings)
        System.getenv("CLAUDE_CONFIG_DIR")?.takeIf { it.isNotBlank() }?.let { return Paths.get(it) }
        return Paths.get(System.getProperty("user.home"), ".claude")
    }

    /**
     * The edit store root — `prefs.storeDir` when the reader has moved it, else [oakDir]
     * (`<config>/oak`, `<config>/claude-observatory` before 0.13.0).
     *
     * This used to be the second half unconditionally, which was correct only while the store could
     * not move. It can now, from this plugin's own "Store location…" popup as well as from the
     * terminal app and VS Code — and every DIRECT read on the Kotlin side goes through here:
     * StoreReader's log/blob/session readers and StoreWatcher's polling root. Ignoring the setting
     * left them all pointed at an abandoned directory: pending badges fell to zero, "Undo all"
     * reported nothing to revert while edits were pending, a double-clicked edit opened a diff of
     * empty-against-empty (readBlob swallows the miss), and the watcher polled a directory it had
     * just re-created, so live refresh never fired again. The CLI-backed panels followed the move,
     * so the tool window showed edits in one pane and nothing in the others.
     *
     * Read straight from prefs.json rather than through the CLI: this is on the read path, and it
     * must answer the same way core does even when the CLI is missing from PATH. Cached for a second
     * so a poll does not re-read it per call; [forgetRoot] drops the cache the moment a move lands.
     */
    @Volatile private var rootCache: Pair<Long, Path>? = null

    /** OAK's own folder in the config dir, which holds prefs.json and is the default store root: `oak` (core data-dir.ts),
     *  or `claude-observatory`, its name before 0.13.0, while only that one is there. The CLI renames it on its first run
     *  and leaves a link at the old name; this side only reads, so it follows whichever is there. */
    fun oakDir(): Path {
        val next = configDir().resolve("oak")
        val old = configDir().resolve("claude-observatory")
        return if (!java.nio.file.Files.isDirectory(next) && java.nio.file.Files.isDirectory(old)) old else next
    }

    fun rootDir(): Path {
        val now = System.currentTimeMillis()
        rootCache?.let { (at, dir) -> if (now - at < 1_000) return dir }
        val fallback = oakDir()
        val dir = runCatching {
            val text = java.nio.file.Files.readString(fallback.resolve("prefs.json"))
            val o = com.google.gson.JsonParser.parseString(text).asJsonObject
            val raw = o.get("storeDir")?.takeIf { it.isJsonPrimitive }?.asString?.trim().orEmpty()
            if (raw.isEmpty() || !isStorePath(raw)) fallback else Paths.get(expandHome(raw))
        }.getOrDefault(fallback)
        rootCache = now to dir
        return dir
    }

    /** Drop the cached root. Called when a move lands, so the next read follows it immediately. */
    fun forgetRoot() {
        rootCache = null
    }

    /** True when oak sync's backup is a folder (prefs.json `sync.backup.kind`, which the CLI writes), which keeps its
     *  copy of a deleted session's store: what a delete's confirmation says depends on it (deleteWords). Read straight
     *  from prefs.json, as [rootDir] reads the store's place, so the dialog asks nothing of the CLI before it opens. A
     *  prefs.json an OAK older than 0.11.0 rewrote (it lacks the `prefsFormat` mark every later OAK writes, which that
     *  OAK drops with `sync`) and that holds no `sync` is read as oak sync's copy of it holds it (`sync/settings.json`),
     *  which the CLI writes back at its next listing or sync run (core keptPrefs). */
    fun folderBackup(): Boolean = runCatching {
        val prefs = com.google.gson.JsonParser.parseString(java.nio.file.Files.readString(oakDir().resolve("prefs.json"))).asJsonObject
        val o = if (prefs.has("prefsFormat") || prefs.has("sync")) prefs
            else runCatching { com.google.gson.JsonParser.parseString(java.nio.file.Files.readString(rootDir().resolve("sync").resolve("settings.json"))).asJsonObject }.getOrDefault(prefs)
        o.getAsJsonObject("sync")?.getAsJsonObject("backup")?.get("kind")?.asString == "folder"
    }.getOrDefault(false)

    /** Absolute, or the home (`~`, `~/…`), as core's isAbsoluteStorePath: any other path resolves against the folder the
     *  process started in, so the IDE would look for the store where no other surface does. */
    private fun isStorePath(p: String): Boolean = p == "~" || p.startsWith("~/") || p.startsWith("~\\") || Paths.get(p).isAbsolute

    /** `~` is the reader's own shorthand in that setting; every path below wants a real one. */
    private fun expandHome(p: String): String = when {
        p == "~" -> System.getProperty("user.home")
        p.startsWith("~/") || p.startsWith("~\\") ->
            Paths.get(System.getProperty("user.home"), p.substring(2)).toString()
        else -> p
    }

    fun storeDir(sessionId: String): Path = rootDir().resolve(sessionId)

    /** The folder of every demo session's scratch folder, as core's demoScratchRoot builds it: Exit Demo closes editors
     *  open under it before the cleanup removes it. */
    fun demoScratchRoot(): Path = oakDir().resolve(".demo-scratch")

    /** Where the guided tour saves a demo session's trace, as core's demoTracePath builds it: inside that session's scratch
     *  folder under [oakDir], which Exit Demo (`demo --clean`) removes. Null for a session that is not a demo, or whose
     *  scratch folder lacks the marker that cleanup is gated on, since a file written there would outlive Exit Demo. */
    fun demoTracePath(sessionId: String): Path? {
        if (!ObservatoryCli.isDemoSession(sessionId)) return null
        val dir = demoScratchRoot().resolve(sessionId)
        return if (java.nio.file.Files.exists(dir.resolve(".observatory-demo"))) dir.resolve("oak-trace-$sessionId.json") else null
    }

    /** A file of a session's store as reads find it: its own, else the copy of another machine's ([sessionReplica]). */
    fun logPath(sessionId: String): Path = readable(sessionId, storeDir(sessionId).resolve("log.jsonl")) { it.resolve("log.jsonl") }

    fun blobPath(sessionId: String, sha: String): Path = readable(sessionId, storeDir(sessionId).resolve("blobs").resolve(sha)) { it.resolve("blobs").resolve(sha) }

    private fun readable(sessionId: String, own: Path, inCopy: (Path) -> Path): Path =
        if (java.nio.file.Files.exists(own)) own else sessionReplica(sessionId)?.let { inCopy(it.dir) } ?: own

    /** The copy oak sync keeps here of another machine's session, as core's sessionReplica: read from, never written to —
     *  its file paths are [machine]'s, and the CLI refuses every verb that writes to it. */
    data class Replica(val dir: Path, val host: String, val machine: String)

    private val replicaHost = Regex("^[0-9a-f]{12}$")
    private val safeSessionId = Regex("^[A-Za-z0-9._-]{1,128}$")

    /** `<root>/sync/replicas/<host>/<id>`, only while this machine holds no store folder of [sessionId] and exactly one
     *  machine's copy is here; null otherwise. */
    fun sessionReplica(sessionId: String): Replica? = try {
        if (!safeSessionId.matches(sessionId) || sessionId == "." || sessionId == ".." || java.nio.file.Files.exists(storeDir(sessionId))) null
        else {
            val base = rootDir().resolve("sync").resolve("replicas")
            val hosts = if (!java.nio.file.Files.isDirectory(base)) emptyList()
                else java.nio.file.Files.list(base).use { s -> s.map { it.fileName.toString() }.filter { replicaHost.matches(it) && java.nio.file.Files.isDirectory(base.resolve(it).resolve(sessionId)) }.toList() }
            hosts.singleOrNull()?.let { Replica(base.resolve(it).resolve(sessionId), it, replicaLabel(it)) }
        }
    } catch (_: Exception) {
        null
    }

    private val labels = java.util.concurrent.ConcurrentHashMap<String, Pair<Long, String>>()

    /** The machine's label as oak sync last read its inventory (`sync/index/<host>.json`), else its id, as core names it. */
    private fun replicaLabel(host: String): String = try {
        val f = rootDir().resolve("sync").resolve("index").resolve("$host.json")
        val at = java.nio.file.Files.getLastModifiedTime(f).toMillis()
        labels[host]?.takeIf { it.first == at }?.second
            ?: (com.google.gson.JsonParser.parseString(java.nio.file.Files.readString(f)).asJsonObject.get("label")
                ?.takeIf { it.isJsonPrimitive }?.asString?.takeIf { it.isNotEmpty() } ?: host).also { labels[host] = at to it }
    } catch (_: Exception) {
        host
    }

    /**
     * Claude Code's project-dir mangling, as core's mangleCwd: every non-alphanumeric char becomes '-',
     * and a name over 200 chars keeps its first 200 plus '-' and the path's base-36 hash (Claude Code
     * 2.1.x). Kotlin's String.hashCode is the same 31-multiplier hash; abs is taken on a Long so
     * Int.MIN_VALUE stays positive, as JavaScript's Math.abs keeps it.
     */
    fun mangleCwd(cwd: String): String {
        val slug = cwd.replace(Regex("[^a-zA-Z0-9]"), "-")
        if (slug.length <= 200) return slug
        return slug.substring(0, 200) + "-" + kotlin.math.abs(cwd.hashCode().toLong()).toString(36)
    }

    fun projectDir(cwd: String): Path = configDir().resolve("projects").resolve(mangleCwd(cwd))

    fun statuslineCache(): Path = configDir().resolve("statusline-last.json")

    /** True if the capture hooks are wired into settings.json — the marker install.ts writes. Both the
     *  current `oak-observatory-hook` and the pre-rename `claude-observatory-hook` count, so an existing
     *  install still reads as hooked until `oak init` migrates it in place. */
    fun hooksInstalled(): Boolean = runCatching {
        val s = java.nio.file.Files.readString(configDir().resolve("settings.json"))
        s.contains("oak-observatory-hook") || s.contains("claude-observatory-hook")
    }.getOrDefault(false)

    /**
     * Canonicalize a path's DRIVE-LETTER case — the Kotlin mirror of core's canonPath (issue #43).
     * Same total, platform-independent string transform; see paths.ts for the full rationale.
     */
    fun canonPath(p: String): String {
        if (p.length >= 2 && p[1] == ':' && (p.length == 2 || p[2] == '\\' || p[2] == '/')) {
            val d = p[0]
            if (d in 'a'..'z') return d.uppercaseChar() + p.substring(1)
        }
        return p
    }

    /**
     * Editor→store path bridge (#43): IntelliJ VirtualFile paths are system-independent
     * (`C:/repo/x.ts`) while store records are OS-native (`C:\repo\x.ts` on Windows) — so a raw
     * `record.file == vf.path` join can never match on Windows. Flips separators only for
     * drive-letter-shaped paths (a backslash is a legal filename character on POSIX, and the drive
     * shape is what makes it unambiguously a Windows path), then canonicalizes the drive case.
     * UNC paths (`//server/share`) are left as-is — out of #43's scope.
     */
    fun storeKey(editorPath: String): String {
        val driveShaped = editorPath.length >= 2 && editorPath[1] == ':' &&
            (editorPath.length == 2 || editorPath[2] == '/' || editorPath[2] == '\\')
        val native = if (driveShaped) editorPath.replace('/', '\\') else editorPath
        return canonPath(native)
    }
}

package com.cellobservatory.observatory.model

import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser

/**
 * `oak tracelet --session <id> --json` (core tracelet.ts traceletView): one session's tracelet, in its five sections, each
 * entry as the line the tracelet view shows. The text is the session's own (prompts, paths, commands): every surface shows
 * it as plain text.
 */
data class TraceletView(
    val session: String,
    /** The folder read: this machine's tracelet, or the copy oak sync keeps of another machine's; null when there is none. */
    val dir: String?,
    /** The machine a copy oak sync fetched came from; null for this machine's own tracelet. */
    val copyFrom: String?,
    /** Activity, Edits, Logs, File versions and Sync, always all five and in that order. */
    val sections: List<Section>,
) {
    /** [total] is how many entries the tracelet holds (null for Sync, which is not a list), [truncated] how many older ones
     *  were left out; [lines] are the newest, oldest first. */
    data class Section(val title: String, val lines: List<String>, val total: Int?, val truncated: Int, val note: String?)
}

object TraceletParser {
    val TITLES = listOf("Activity", "Edits", "Logs", "File versions", "Sync")

    private fun JsonObject.str(k: String): String? = get(k)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString
    private fun JsonObject.num(k: String): Number? = get(k)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.asNumber
    private fun JsonObject.obj(k: String): JsonObject? = get(k)?.takeIf { it.isJsonObject }?.asJsonObject
    private fun JsonElement.obj(): JsonObject? = takeIf { it.isJsonObject }?.asJsonObject

    /** Null unless [json] is a tracelet view: a failure is never read as an empty tracelet. */
    fun parse(json: String?, now: Long = System.currentTimeMillis()): TraceletView? = try {
        val o = json?.let { JsonParser.parseString(it) }?.obj()
        val session = o?.str("session")
        val sections = o?.obj("sections")
        if (o == null || session == null || sections == null) null
        else {
            val t = { e: JsonObject -> relTime(e.num("ts")?.toLong() ?: 0L, now) }
            fun list(key: String, title: String, line: (JsonObject) -> String): TraceletView.Section {
                val s = sections.obj(key)
                val entries = s?.get("entries")?.takeIf { it.isJsonArray }?.asJsonArray?.mapNotNull { it.obj() }.orEmpty()
                return TraceletView.Section(title, entries.map(line), s?.num("total")?.toInt() ?: entries.size, s?.num("truncated")?.toInt() ?: 0, s?.str("note"))
            }
            val sync = sections.obj("sync")
            val copy = sync?.obj("copy")
            val copyFrom = o.obj("source")?.takeIf { it.str("kind") == "replica" }?.str("machine") ?: copy?.str("machine")
            TraceletView(
                session = session,
                dir = o.str("dir"),
                copyFrom = copyFrom,
                sections = listOf(
                    list("activity", TITLES[0]) { e ->
                        val what = when (e.str("kind")) {
                            "prompt" -> e.str("promptText") ?: e.str("label").orEmpty()
                            "reasoning" -> "${e.str("label").orEmpty()}: ${e.str("reasoning").orEmpty()}"
                            // A command whole (the Feed's `cmd`), not its one-line head, which the Feed cuts at 300 characters.
                            else -> e.str("label").orEmpty() + ((e.str("cmd") ?: e.str("target"))?.let { " $it" } ?: "") +
                                (if (e.get("ok")?.takeIf { it.isJsonPrimitive }?.asBoolean == false) "  (failed)" else "")
                        }
                        "${t(e)}  ${e.str("kind").orEmpty().padEnd(10)} $what"
                    },
                    list("edits", TITLES[1]) { e ->
                        "${t(e)}  #${e.num("id")?.toInt() ?: "?"}  ${e.str("tool").orEmpty()}  ${e.str("status").orEmpty()}  ${e.str("file").orEmpty()}"
                    },
                    list("logs", TITLES[2]) { e -> "${t(e)}  ${e.str("source").orEmpty()}  ${e.str("text").orEmpty()}" },
                    list("versions", TITLES[3]) { e ->
                        val size = e.num("size")?.toLong()?.let(::compactBytes) ?: "missing"
                        val whose = if (e.get("staging")?.takeIf { it.isJsonPrimitive }?.asBoolean == true) "  (staging)"
                            else e.num("edit")?.let { "  (edit #${it.toInt()})" } ?: ""
                        "${t(e)}  ${e.str("hash").orEmpty().take(12)}  $size  ${e.str("file").orEmpty()}$whose"
                    },
                    TraceletView.Section(TITLES[4], syncLines(sync, copy, now), null, 0, null),
                ),
            )
        }
    } catch (_: Exception) {
        null
    }

    private fun syncLines(sync: JsonObject?, copy: JsonObject?, now: Long): List<String> {
        if (sync == null) return emptyList()
        val gen = sync.str("generation")
        val marked = sync.get("generationMarked")?.takeIf { it.isJsonPrimitive }?.asBoolean == true
        val last = sync.num("lastSyncMs")?.toLong()?.takeIf { it > 0 }
        return listOf(
            if (copy != null) "A copy oak sync fetched from ${copy.str("machine").orEmpty()} (${copy.str("host").orEmpty()})" else "This machine's own",
            "Generation   ${gen ?: "—"}" + (if (gen == null) "" else if (marked) "   (written down by oak sync)" else "   (not written down by oak sync yet)"),
            "Last synced  ${last?.let { relTime(it, now) } ?: "never"}",
        )
    }

    /** A tab's title: the section, and how many entries the tracelet holds. */
    fun tabTitle(s: TraceletView.Section): String = s.title + (s.total?.let { " ($it)" } ?: "")

    /** A section as the view shows it: how many older entries were left out and why it is partial, when either, then its
     *  entries, oldest first. */
    fun sectionText(s: TraceletView.Section): String = buildString {
        if (s.truncated > 0 && s.total != null) append("The newest ${s.total - s.truncated} of ${s.total}: ${s.truncated} older left out.\n")
        s.note?.let { append("Partial: ").append(it).append(".\n") }
        if (isNotEmpty()) append('\n')
        append(if (s.lines.isEmpty()) "Nothing recorded." else s.lines.joinToString("\n"))
    }

    /** The view's header: the session, the folder read, whose copy it is, and when it was last read. */
    fun headerText(v: TraceletView, readAt: Long, failure: String?, refreshSeconds: Int): String = buildString {
        append("Session  ").append(v.session).append('\n')
        append("Folder   ").append(v.dir ?: "no tracelet folder on this machine").append('\n')
        if (v.copyFrom != null) append("A copy oak sync fetched from ").append(v.copyFrom).append(", read as oak sync keeps it here.\n")
        append("Read-only. Read at ").append(relTime(readAt)).append(", again every ").append(refreshSeconds).append(" s while this is open.")
        if (failure != null) append("\nThe last read failed: ").append(failure).append(". Showing what was read at ").append(relTime(readAt)).append('.')
    }
}

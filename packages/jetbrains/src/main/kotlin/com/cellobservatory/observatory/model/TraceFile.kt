package com.cellobservatory.observatory.model

import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser

/** A likely secret the CLI's scanner flagged in a trace: its kind, where it is, and a masked preview (never the text). */
data class TraceSecret(val kind: String, val section: String, val index: Int?, val field: String, val preview: String) {
    val where: String
        get() = section + (index?.let { "[$it]" } ?: "") + "." + this.field
}

/** `oak export --preview --json`: what a trace holds before it is saved. [copyFrom] names the machine when the session is a
 *  copy oak sync fetched (`source.kind == "replica"`). */
data class TracePreview(
    val counts: List<Pair<String, Int?>>,
    val sizeBytes: Long,
    val dropped: List<String>,
    val secrets: List<TraceSecret>,
    val errors: List<String>,
    val copyFrom: String?,
)

/** `oak open <file> --json`: another person's trace, one read-only view; or `oak open --session <id> --json`, a session's
 *  trace built from its tracelet here ([fromTracelet], with [path] the tracelet's folder). Its strings come stripped of control
 *  sequences by the CLI; they are still untrusted text, and every surface shows them as plain text. */
data class TraceFileView(
    val path: String,
    val exportedAt: String,
    val tool: String,
    val session: String,
    val title: String,
    val root: String,
    val files: List<File>,
    val edits: List<Edit>,
    val prompts: List<String>?,
    val actions: List<String>?,
    val subagents: Int?,
    val secrets: List<TraceSecret>,
    val errors: List<String>,
    val fromTracelet: Boolean = false,
    /** The machine a copy oak sync fetched came from, for a session's trace built from that copy. */
    val copyFrom: String? = null,
) {
    data class File(val path: String, val added: Int, val removed: Int, val edits: List<Int>)
    data class Edit(val n: Int, val file: String, val op: String, val added: Int, val removed: Int, val diff: String, val ts: Long)
}

object TraceParser {
    private fun JsonObject.str(k: String): String? = get(k)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString
    private fun JsonObject.num(k: String): Number? = get(k)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.asNumber
    private fun JsonObject.arr(k: String) = get(k)?.takeIf { it.isJsonArray }?.asJsonArray
    private fun JsonElement.obj(): JsonObject? = takeIf { it.isJsonObject }?.asJsonObject
    private fun strings(o: JsonObject, k: String): List<String> =
        o.arr(k)?.mapNotNull { e -> e.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString }.orEmpty()

    private fun secrets(o: JsonObject): List<TraceSecret> = o.arr("secrets")?.mapNotNull { e ->
        val s = e.obj() ?: return@mapNotNull null
        TraceSecret(s.str("kind") ?: return@mapNotNull null, s.str("section") ?: "", s.num("index")?.toInt(), s.str("field") ?: "", s.str("preview") ?: "")
    }.orEmpty()

    /** Null when [json] is not a preview: a failure is never read as an empty trace. */
    fun preview(json: String?): TracePreview? = try {
        val o = json?.let { JsonParser.parseString(it) }?.obj()
        val counts = o?.get("counts")?.obj()
        if (o == null || counts == null || o.num("sizeBytes") == null) null
        else TracePreview(
            counts = counts.entrySet().map { (k, v) -> k to v.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.asInt },
            sizeBytes = o.num("sizeBytes")!!.toLong(),
            dropped = strings(o, "dropped"),
            secrets = secrets(o),
            errors = strings(o, "errors"),
            copyFrom = o.get("source")?.obj()?.takeIf { it.str("kind") == "replica" }?.str("machine"),
        )
    } catch (_: Exception) {
        null
    }

    /** Null unless [json] is `oak open`'s view of a trace file (`source.kind == "trace-file"`), or of a session's trace built
     *  from its tracelet here (`"session-store"`). */
    fun file(json: String?): TraceFileView? = try {
        val o = json?.let { JsonParser.parseString(it) }?.obj()
        val src = o?.get("source")?.obj()
        val live = src?.str("kind") == "session-store"
        if (o == null || src == null || (src.str("kind") != "trace-file" && !live)) null
        else TraceFileView(
            path = src.str(if (live) "store" else "path") ?: "",
            exportedAt = src.str("exportedAt") ?: "",
            tool = src.str("tool") ?: "",
            session = src.str("session") ?: "",
            title = src.str("title") ?: "",
            root = src.str("root") ?: "",
            files = o.arr("files")?.mapNotNull { e ->
                val f = e.obj() ?: return@mapNotNull null
                TraceFileView.File(f.str("path") ?: return@mapNotNull null, f.num("added")?.toInt() ?: 0, f.num("removed")?.toInt() ?: 0,
                    f.arr("edits")?.mapNotNull { n -> n.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.asInt }.orEmpty())
            }.orEmpty(),
            edits = o.arr("edits")?.mapNotNull { e ->
                val d = e.obj() ?: return@mapNotNull null
                TraceFileView.Edit(d.num("n")?.toInt() ?: return@mapNotNull null, d.str("file") ?: "", d.str("op") ?: "",
                    d.num("added")?.toInt() ?: 0, d.num("removed")?.toInt() ?: 0, d.str("diff") ?: "", d.num("ts")?.toLong() ?: 0L)
            }.orEmpty(),
            prompts = o.arr("prompts")?.mapNotNull { e -> e.obj()?.str("text") },
            actions = o.arr("actions")?.mapNotNull { e ->
                val a = e.obj() ?: return@mapNotNull null
                "${a.str("tool") ?: ""}  ${a.str("cmd") ?: a.str("target") ?: ""}" +
                    (if (a.get("isError")?.takeIf { it.isJsonPrimitive }?.asBoolean == true) "  · error" else "")
            },
            subagents = o.arr("subagents")?.size(),
            secrets = secrets(o),
            errors = strings(o, "errors"),
            fromTracelet = live,
            copyFrom = src.get("replica")?.obj()?.str("machine"),
        )
    } catch (_: Exception) {
        null
    }

    /** What the trace file viewer's header says, as plain text: that it was read from a file and is read-only, then the
     *  file's own title, session, export time and tool, root, its counts, each likely secret, and its warnings. */
    fun headerText(v: TraceFileView): String = buildString {
        if (v.fromTracelet) append("Built from the tracelet at ").append(v.path).append(v.copyFrom?.let { ", a copy oak sync fetched from $it" } ?: "").append('\n')
        else append("Read from a file: ").append(v.path).append('\n')
        append("Read-only — nothing in it can be kept, undone, commented on or sent.\n\n")
        append(v.title.ifBlank { "Untitled session" }).append('\n')
        append("Session   ").append(v.session).append('\n')
        append(if (v.fromTracelet) "Built     " else "Exported  ").append(v.exportedAt).append(" by ").append(v.tool).append('\n')
        append("Root      ").append(v.root).append('\n')
        append(v.files.size).append(" file").append(if (v.files.size == 1) "" else "s").append(" · ")
            .append(v.edits.size).append(" edit").append(if (v.edits.size == 1) "" else "s").append(" · ")
            .append(v.prompts?.size?.toString() ?: "no").append(" prompts · ")
            .append(v.actions?.size?.toString() ?: "no").append(" actions")
            .append(v.subagents?.let { " · $it subagents" } ?: "").append('\n')
        if (v.secrets.isNotEmpty()) {
            append("\nLikely secrets (").append(v.secrets.size).append(") — the file holds them as captured:\n")
            for (s in v.secrets) append("  ").append(s.kind).append(" in ").append(s.where).append("  ").append(s.preview).append('\n')
        }
        if (v.errors.isNotEmpty()) {
            append("\nTrace warnings:\n")
            for (e in v.errors) append("  ").append(e).append('\n')
        }
    }

    /** The Files list: each file with its +/−, then its edits beneath it, each row naming the edit whose diff it shows. */
    fun fileRows(v: TraceFileView): List<Pair<String, Int?>> {
        val byN = v.edits.associateBy { it.n }
        return v.files.flatMap { f ->
            listOf("${f.path}   +${f.added} −${f.removed}" to null) +
                f.edits.mapNotNull { byN[it] }.map { e -> "      #${e.n} ${e.op} +${e.added} −${e.removed}" to e.n }
        }
    }

    /** The preview as plain text, for the confirm dialog: the size, each likely secret, what was left out or not built, and
     *  each section's count. */
    fun previewText(p: TracePreview): String = buildString {
        append("Size: ").append(compactBytes(p.sizeBytes)).append(" (").append(p.sizeBytes).append(" bytes)\n")
        if (p.copyFrom != null) append("A copy oak sync fetched from ").append(p.copyFrom).append(".\n")
        append('\n')
        if (p.secrets.isEmpty()) append("No likely secrets were flagged.\n")
        else {
            append("Likely secrets (").append(p.secrets.size).append(") — the trace holds them as captured; nothing is removed:\n")
            for (s in p.secrets) append("  ").append(s.kind).append(" in ").append(s.where).append("  ").append(s.preview).append('\n')
        }
        if (p.dropped.isNotEmpty()) {
            append("\nLeft out to fit the 64 MiB limit:\n")
            for (d in p.dropped) append("  ").append(d).append('\n')
        }
        val failed = p.errors.filter { it !in p.dropped }
        if (failed.isNotEmpty()) {
            append("\nNot in the trace — could not be built:\n")
            for (e in failed) append("  ").append(e).append('\n')
        }
        append("\nWhat it holds:\n")
        for ((k, v) in p.counts) append("  ").append(k).append("  ").append(v?.toString() ?: "unavailable").append('\n')
    }
}

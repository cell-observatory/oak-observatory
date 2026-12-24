package com.cellobservatory.observatory.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** `oak export --preview --json` and `oak open <file> --json`, as the CLI prints them (shapes copied from its output over a
 *  synthetic session), read into what the confirm step and the read-only trace viewer show. */
class TraceParserTest {
    private val key = "AKIA" + "Z".repeat(16)

    private val preview = """{"counts":{"summary":1,"edits":1,"skips":0,"prompts":0,"actions":0,"tasks":0,"subagents":0,"egress":0,"outsideWrites":0,"observations":1,"usage":null},
        "sizeBytes":2525,"dropped":["size limit: observations left out"],"secrets":[{"kind":"aws-access-key","section":"edits","index":0,"field":"diff","preview":"AKI…"}],
        "errors":["transcript unavailable","size limit: observations left out"]}"""

    private val opened = """{"source":{"kind":"trace-file","path":"/work/shared/t.json","exportedAt":"2026-02-01T00:00:00.000Z","tool":"oak 0.0.0-test","session":"kt-fixture",
        "title":"Shared red <html><b>title</b>","root":"/work/project"},"summary":{"session":"kt-fixture","units":1},
        "files":[{"path":"/work/project/app.txt","added":1,"removed":0,"edits":[1]}],
        "edits":[{"n":1,"file":"/work/project/app.txt","op":"modify","added":1,"removed":0,"diff":"--- a\n+++ b\n@@ -1,1 +1,2 @@\n a\n+AWS_ACCESS_KEY_ID=$key\n","ts":1769904001000}],
        "prompts":[{"id":"p1","index":1,"ts":1769904000000,"text":"run <html><img src=x>  now","title":"run"}],
        "actions":[{"ts":1769904000500,"tool":"Bash","category":"exec","target":"echo hi","cmd":"echo hi","ok":true,"isError":false}],
        "subagents":[],"usage":{"available":false},"secrets":[{"kind":"aws-access-key","section":"edits","index":0,"field":"diff","preview":"AKI…"}],"errors":["transcript unavailable"]}"""

    @Test
    fun `a preview reads whole, and its text names each flag masked, what was left out, and every count`() {
        val p = TraceParser.preview(preview)!!
        assertEquals(2525L, p.sizeBytes)
        assertEquals(listOf("summary", "edits", "skips", "prompts", "actions", "tasks", "subagents", "egress", "outsideWrites", "observations", "usage"), p.counts.map { it.first })
        assertEquals(null, p.counts.last().second)
        assertEquals("edits[0].diff", p.secrets.single().where)
        assertNull(p.copyFrom)
        val text = TraceParser.previewText(p)
        assertTrue(text, text.contains("Likely secrets (1)"))
        assertTrue(text, text.contains("aws-access-key in edits[0].diff  AKI…"))
        assertTrue(text, text.contains("Left out to fit the 64 MiB limit:\n  size limit: observations left out"))
        assertTrue(text, text.contains("Not in the trace — could not be built:\n  transcript unavailable"))
        assertFalse("a dropped section is listed once, as dropped", text.substringAfter("could not be built").contains("size limit"))
        assertTrue(text, text.contains("usage  unavailable"))
        assertFalse(text.contains(key))
    }

    @Test
    fun `a fetched copy's preview names the machine, and a flagless one says so`() {
        val p = TraceParser.preview("""{"counts":{"edits":0},"sizeBytes":10,"dropped":[],"secrets":[],"errors":[],"source":{"kind":"replica","machine":"lab-b","host":"abcdefabcdef"}}""")!!
        assertEquals("lab-b", p.copyFrom)
        val text = TraceParser.previewText(p)
        assertTrue(text, text.contains("A copy oak sync fetched from lab-b."))
        assertTrue(text, text.contains("No likely secrets were flagged."))
    }

    @Test
    fun `a failure or another shape is no preview, never an empty one`() {
        for (bad in listOf(null, "", "nope", "{}", """{"counts":{}}""", """{"sizeBytes":1}""", "[]")) assertNull(bad, TraceParser.preview(bad))
    }

    @Test
    fun `oak open reads into a header labelled as read from a file, files with their edits, and plain lists`() {
        val v = TraceParser.file(opened)!!
        val header = TraceParser.headerText(v)
        assertTrue(header, header.startsWith("Read from a file: /work/shared/t.json\nRead-only — nothing in it can be kept, undone, commented on or sent."))
        assertTrue(header, header.contains("Exported  2026-02-01T00:00:00.000Z by oak 0.0.0-test"))
        assertTrue(header, header.contains("Session   kt-fixture"))
        assertTrue(header, header.contains("Root      /work/project"))
        assertTrue(header, header.contains("1 file · 1 edit · 1 prompts · 1 actions · 0 subagents"))
        assertTrue(header, header.contains("aws-access-key in edits[0].diff  AKI…"))
        assertTrue(header, header.contains("Trace warnings:\n  transcript unavailable"))
        assertEquals(listOf("/work/project/app.txt   +1 −0" to null, "      #1 modify +1 −0" to 1), TraceParser.fileRows(v))
        assertTrue(v.edits.single().diff.contains(key))
        assertEquals(listOf("run <html><img src=x>  now"), v.prompts)
        assertEquals(listOf("Bash  echo hi"), v.actions)
    }

    @Test
    fun `a session's trace built from its tracelet here reads into the same view, labelled as built from it`() {
        val built = opened.replace(
            """"source":{"kind":"trace-file","path":"/work/shared/t.json",""",
            """"source":{"kind":"session-store","store":"/work/home/.claude/oak/kt-fixture","replica":{"machine":"lab-b","host":"abcdef012345"},""",
        )
        val v = TraceParser.file(built)!!
        assertTrue(v.fromTracelet)
        assertEquals("/work/home/.claude/oak/kt-fixture", v.path)
        assertEquals("lab-b", v.copyFrom)
        val header = TraceParser.headerText(v)
        assertTrue(header, header.startsWith("Built from the tracelet at /work/home/.claude/oak/kt-fixture, a copy oak sync fetched from lab-b\nRead-only"))
        assertTrue(header, header.contains("Built     2026-02-01T00:00:00.000Z by oak 0.0.0-test"))
        assertEquals("the same files and edits as a file's", TraceParser.fileRows(TraceParser.file(opened)!!), TraceParser.fileRows(v))
        val own = TraceParser.file(built.replace(""""replica":{"machine":"lab-b","host":"abcdef012345"}""", """"replica":null"""))!!
        assertNull(own.copyFrom)
        assertTrue(TraceParser.headerText(own).startsWith("Built from the tracelet at /work/home/.claude/oak/kt-fixture\n"))
        assertFalse("a file stays a file", TraceParser.file(opened)!!.fromTracelet)
    }

    @Test
    fun `anything but oak open's view of a trace file is refused`() {
        for (bad in listOf(null, "", "{", "{}", """{"source":{"kind":"replica"}}""", """{"source":"trace-file"}""")) assertNull(bad, TraceParser.file(bad))
    }
}

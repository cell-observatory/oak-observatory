package com.cellobservatory.observatory.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** `oak tracelet --session <id> --json`, as the CLI prints it (shapes copied from its output over a synthetic session, the
 *  first with `--limit 2`), read into the tracelet view's five sections. */
class TraceletParserTest {
    private val now = 1_760_000_010_000L
    private fun t(ts: Long) = relTime(ts, now)

    private val own = """{"session":"s-kt-fixture","dir":"/work/home/.claude/oak/s-kt-fixture","limit":2,"sections":{
        "activity":{"entries":[{"ts":1760000002000,"kind":"action","label":"Write","target":"/work/project/f2.txt","category":"edit","ok":true,"editId":2},
            {"ts":1760000003000,"kind":"action","label":"Edit","target":"/work/project/f3.txt","category":"edit","ok":true,"editId":3}],
            "total":2,"truncated":0,"note":"no transcript — showing captured edits and hook events"},
        "edits":{"entries":[{"id":2,"ts":1760000002000,"tool":"Write","file":"/work/project/f2.txt","status":"undone"},
            {"id":3,"ts":1760000003000,"tool":"Edit","file":"/work/project/f3.txt","status":"pending"}],"total":3,"truncated":1},
        "logs":{"entries":[{"ts":1760000000500,"source":"capture-events.jsonl","kind":"compact","text":"compact phase=pre"}],"total":1,"truncated":0},
        "versions":{"entries":[{"ts":1760000002000,"file":"/work/project/f2.txt","hash":"81db67b6a5702b9b68f0016f061c409bf3fb16d062fc854d1b424bb4e9c28c56","size":3,"edit":2},
            {"ts":1760000003000,"file":"/work/project/f3.txt","hash":"1875add404b2a01dbb52d1e58dee41d1f480be457a34bd7e1bd2a69d53f35db3","size":3,"edit":3}],"total":4,"truncated":2},
        "sync":{"copy":null,"generation":"8a2d1166508dffa4","generationMarked":false,"lastSyncMs":null}}}"""

    private val copy = """{"session":"s-kt-copy","dir":"/work/home/.claude/oak/sync/replicas/abcdef012345/s-kt-copy","limit":200,"sections":{
        "activity":{"entries":[],"total":0,"truncated":0},
        "edits":{"entries":[{"id":4,"ts":1760000004000,"tool":"Edit","file":"/remote/w/x.txt","status":"kept"}],"total":1,"truncated":0},
        "logs":{"entries":[],"total":0,"truncated":0},
        "versions":{"entries":[{"ts":1760000004000,"file":"/remote/w/x.txt","hash":"${"b".repeat(64)}","size":7,"edit":4}],"total":1,"truncated":0},
        "sync":{"copy":{"machine":"lab-b","host":"abcdef012345"},"generation":"0123456789abcdef","generationMarked":true,"lastSyncMs":1760000005000}},
        "source":{"kind":"replica","machine":"lab-b","host":"abcdef012345"}}"""

    @Test
    fun `the five sections, in order, each entry a line in time order`() {
        val v = TraceletParser.parse(own, now)!!
        assertEquals("s-kt-fixture", v.session)
        assertEquals("/work/home/.claude/oak/s-kt-fixture", v.dir)
        assertNull("this machine's own", v.copyFrom)
        assertEquals(listOf("Activity", "Edits", "Logs", "File versions", "Sync"), v.sections.map { it.title })
        val (activity, edits, logs, versions, sync) = v.sections
        assertEquals(listOf("${t(1760000002000)}  action     Write /work/project/f2.txt", "${t(1760000003000)}  action     Edit /work/project/f3.txt"), activity.lines)
        assertEquals(listOf("${t(1760000002000)}  #2  Write  undone  /work/project/f2.txt", "${t(1760000003000)}  #3  Edit  pending  /work/project/f3.txt"), edits.lines)
        assertEquals(listOf("${t(1760000000500)}  capture-events.jsonl  compact phase=pre"), logs.lines)
        assertEquals(listOf("${t(1760000002000)}  81db67b6a570  3B  /work/project/f2.txt  (edit #2)", "${t(1760000003000)}  1875add404b2  3B  /work/project/f3.txt  (edit #3)"), versions.lines)
        assertEquals(listOf("This machine's own", "Generation   8a2d1166508dffa4   (not written down by oak sync yet)", "Last synced  never"), sync.lines)
        assertEquals(listOf("Activity (2)", "Edits (3)", "Logs (1)", "File versions (4)", "Sync"), v.sections.map(TraceletParser::tabTitle))
    }

    @Test
    fun `a section with more than it shows says how many older ones it left out, and a partial one says why`() {
        val (activity, edits, logs, versions) = TraceletParser.parse(own, now)!!.sections
        assertTrue(TraceletParser.sectionText(edits), TraceletParser.sectionText(edits).startsWith("The newest 2 of 3: 1 older left out.\n\n${t(1760000002000)}  #2"))
        assertTrue(TraceletParser.sectionText(versions).startsWith("The newest 2 of 4: 2 older left out.\n\n"))
        assertTrue(TraceletParser.sectionText(activity).startsWith("Partial: no transcript — showing captured edits and hook events.\n\n"))
        assertFalse("all of it shown: nothing is said", TraceletParser.sectionText(logs).contains("left out"))
        assertEquals("${t(1760000000500)}  capture-events.jsonl  compact phase=pre", TraceletParser.sectionText(logs))
    }

    @Test
    fun `a copy oak sync fetched says whose it is, in the header and the Sync section`() {
        val v = TraceletParser.parse(copy, now)!!
        assertEquals("lab-b", v.copyFrom)
        assertEquals(listOf("A copy oak sync fetched from lab-b (abcdef012345)", "Generation   0123456789abcdef   (written down by oak sync)", "Last synced  ${t(1760000005000)}"), v.sections[4].lines)
        val head = TraceletParser.headerText(v, now, null, 3)
        assertTrue(head, head.contains("Folder   /work/home/.claude/oak/sync/replicas/abcdef012345/s-kt-copy\n"))
        assertTrue(head, head.contains("A copy oak sync fetched from lab-b, read as oak sync keeps it here."))
        assertTrue(head, head.contains("Read-only. Read at ${relTime(now)}, again every 3 s while this is open."))
        assertEquals("Nothing recorded.", TraceletParser.sectionText(v.sections[0]))
        // Without the CLI's source marker, the Sync section still names the machine.
        assertEquals("lab-b", TraceletParser.parse(copy.replace(""","source":{"kind":"replica","machine":"lab-b","host":"abcdef012345"}""", ""), now)!!.copyFrom)
    }

    @Test
    fun `the header says when there is no folder, and when the last read failed`() {
        val v = TraceletParser.parse(own.replace("\"dir\":\"/work/home/.claude/oak/s-kt-fixture\"", "\"dir\":null"), now)!!
        assertNull(v.dir)
        val head = TraceletParser.headerText(v, now, "no session s-kt-fixture on this machine", 3)
        assertTrue(head, head.contains("Folder   no tracelet folder on this machine\n"))
        assertTrue(head, head.endsWith("The last read failed: no session s-kt-fixture on this machine. Showing what was read at ${relTime(now)}."))
    }

    @Test
    fun `prompts, replies, failures, staging and missing versions read as the CLI's text does`() {
        val json = """{"session":"s","dir":"/d","limit":200,"sections":{
            "activity":{"entries":[{"ts":1,"kind":"prompt","label":"prompt","promptText":"fix the <html><b>parser</b>\nplease"},
                {"ts":2,"kind":"reasoning","label":"said","reasoning":"done"},
                {"ts":3,"kind":"action","label":"Bash","target":"make test","ok":false},
                {"ts":3,"kind":"action","label":"Bash","target":"make all --jobs…","cmd":"make all --jobs 8 && make test","ok":true}],"total":4,"truncated":0},
            "versions":{"entries":[{"ts":4,"file":"/w/inflight.txt","hash":"cafe","size":null,"edit":null,"staging":true}],"total":1,"truncated":0}}}"""
        val v = TraceletParser.parse(json, now)!!
        assertEquals(listOf(
            "${t(1)}  prompt     fix the <html><b>parser</b>\nplease",
            "${t(2)}  reasoning  said: done",
            "${t(3)}  action     Bash make test  (failed)",
            "${t(3)}  action     Bash make all --jobs 8 && make test",
        ), v.sections[0].lines)
        assertEquals(listOf("${t(4)}  cafe  missing  /w/inflight.txt  (staging)"), v.sections[3].lines)
        assertEquals("a section the CLI did not send is empty, not an error", "Nothing recorded.", TraceletParser.sectionText(v.sections[1]))
        assertEquals(emptyList<String>(), v.sections[4].lines)
    }

    @Test
    fun `anything that is not a tracelet view is no view`() {
        assertNull(TraceletParser.parse(null))
        assertNull(TraceletParser.parse(""))
        assertNull(TraceletParser.parse("oak: no session s on this machine"))
        assertNull(TraceletParser.parse("{}"))
        assertNull(TraceletParser.parse("""{"dir":"/d","oak":"/d"}"""))
        assertNull("oak tracelet --json, the folder alone", TraceletParser.parse("""{"dir":"/d","moved":false,"default":"/d"}"""))
        assertNull("a trace view", TraceletParser.parse("""{"source":{"kind":"session-store"},"files":[],"edits":[]}"""))
    }
}

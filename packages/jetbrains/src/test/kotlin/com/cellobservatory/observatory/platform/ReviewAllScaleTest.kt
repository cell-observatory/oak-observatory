package com.cellobservatory.observatory.platform

import com.cellobservatory.observatory.core.ClaudePaths
import com.cellobservatory.observatory.model.EditRecord
import com.cellobservatory.observatory.ui.ReviewAllEditor
import com.cellobservatory.observatory.ui.ReviewAllSpec
import com.cellobservatory.observatory.ui.ReviewAllVirtualFile
import com.intellij.openapi.util.Disposer
import com.intellij.util.ui.UIUtil
import java.awt.Container
import java.nio.file.Files
import javax.swing.JButton

class ReviewAllScaleTest : ObservatoryPlatformTestCase() {
    private fun buttons(c: Container): List<JButton> = c.components.flatMap { (if (it is JButton) listOf(it) else emptyList()) + (if (it is Container) buttons(it) else emptyList()) }
    private fun pump(until: () -> Boolean): Double {
        val end = System.nanoTime() + 20_000_000_000L
        var longest = 0.0
        while (!until() && System.nanoTime() < end) {
            val start = System.nanoTime()
            UIUtil.dispatchAllInvocationEvents()
            longest = maxOf(longest, (System.nanoTime() - start) / 1e6)
            Thread.sleep(2)
        }
        assertTrue("page finished", until())
        return longest
    }
    fun testLargeSessionPagesReleaseViewers() {
        val dir = Files.createTempDirectory("oak-stacked-scale")
        val old = ClaudePaths.configDirOverride
        ClaudePaths.configDirOverride = dir
        val session = "synthetic-scale"
        val a = "a".repeat(64); val b = "b".repeat(64)
        Files.createDirectories(ClaudePaths.storeDir(session).resolve("blobs"))
        Files.writeString(ClaudePaths.blobPath(session, a), (0..69).joinToString("\n") { "const v$it = $it;" })
        Files.writeString(ClaudePaths.blobPath(session, b), (0..69).joinToString("\n") { "${if (it < 18) "let" else "const"} v$it = $it;" })
        val specs = (1..2616).map { id ->
            val f = dir.resolve("files/${(id-1)%1293}.ts")
            if (id <= 361) { Files.createDirectories(f.parent); Files.writeString(f, "synthetic") }
            ReviewAllSpec(EditRecord(id, id.toLong(), "Edit", f.toString(), a, b, "pending"), f.toString(), 36)
        }
        Files.writeString(ClaudePaths.logPath(session), specs.joinToString("\n") { """{"id":${it.rec.id},"ts":${it.rec.ts},"tool":"Edit","file":"${it.rec.file}","beforeBlob":"$a","afterBlob":"$b","status":"pending"}""" })
        val start = System.nanoTime()
        var last = start
        var longest = 0.0
        // The second longest gap: one pause of a shared runner's garbage collector is not the review blocking the EDT.
        var second = 0.0
        var first = 0.0
        var peakHeap = 0L
        var editor: ReviewAllEditor? = null
        val pulse = javax.swing.Timer(1) {
            val now = System.nanoTime()
            val gap = (now - last) / 1e6
            if (gap > longest) { second = longest; longest = gap } else if (gap > second) second = gap
            last = now
            peakHeap = maxOf(peakHeap, java.lang.management.ManagementFactory.getMemoryMXBean().heapMemoryUsage.used)
            if (first == 0.0 && editor?.let { buttons(it.component as Container).any { b -> b.text == "✓ Keep" } } == true) first = (now - start) / 1e6
        }
        pulse.start()
        editor = ReviewAllEditor(project, ReviewAllVirtualFile(session, specs, "2616 change(s)"))
        try {
            pump { first > 0 && buttons(editor.component as Container).count { it.text == "✓ Keep" } == 10 }
            Thread.sleep(5); UIUtil.dispatchAllInvocationEvents()
            pulse.stop()
            val peakRss = runCatching { Files.readAllLines(java.nio.file.Path.of("/proc/self/status")).first { it.startsWith("VmHWM:") }.trim().split(Regex("\\s+"))[1].toDouble() / 1024 }.getOrNull()
            println("OA1 timing: firstMs=$first longestEdtMs=$longest secondEdtMs=$second peakHeapMiB=${peakHeap / 1048576.0} peakRssMiB=$peakRss")
            assertTrue("first block in about a second: $first", first < 1100)
            assertTrue("EDT yields within 200 ms but once: $second (longest $longest)", second < 200)
            assertTrue("EDT yields within a second always: $longest", longest < 1000)
            // The existing private page entry is driven as the button drives it.
            ReviewAllEditor::class.java.getDeclaredMethod("addPage").apply { isAccessible = true }.invoke(editor)
            pump { buttons(editor.component as Container).count { it.text == "✓ Keep" } >= 10 && buttons(editor.component as Container).any { it.toolTipText == "Keep #11" } }
            val keep = buttons(editor.component as Container).filter { it.text == "✓ Keep" }
            assertEquals("previous viewers must be released, not accumulated", 10, keep.size)
            assertTrue("page preserves order", keep.first().toolTipText == "Keep #11")
        } finally { pulse.stop(); Disposer.dispose(editor); ClaudePaths.configDirOverride = old; dir.toFile().deleteRecursively() }
    }

    private fun <T : java.awt.Component> all(c: Container, type: Class<T>): List<T> =
        c.components.flatMap { (if (type.isInstance(it)) listOf(type.cast(it)) else emptyList()) + (if (it is Container) all(it, type) else emptyList()) }

    /** Issue #179's regenerated plot, in a paged review: a block over the size cap, and one under it that the
     *  platform's comparison gives up on, each preview as a line pointing to the full diff; the page still loads. */
    fun testBlocksTooLargeToComparePreviewWithoutFailingThePage() {
        val dir = Files.createTempDirectory("oak-stacked-large")
        val old = ClaudePaths.configDirOverride
        ClaudePaths.configDirOverride = dir
        val session = "synthetic-large"
        val blobs = mapOf(
            "a" to (0..69).joinToString("\n") { "const v$it = $it;" },
            "b" to (0..69).joinToString("\n") { "${if (it < 18) "let" else "const"} v$it = $it;" },
            // A regenerated SVG: over the cap together.
            "c" to (0 until 92_000).joinToString("\n") { "<circle cx=\"${it % 1200}\" cy=\"${(it * 7) % 800}\"/>" },
            "d" to (0 until 92_000).joinToString("\n") { "<circle cx=\"${it % 1200}\" cy=\"${(it * 13) % 800}\"/>" },
            // Under the cap, but lines drawn from a few values in two orders: too many changes for the comparison.
            "e" to (0 until 25_000).joinToString("\n") { "v${(it * 7919) % 40}" },
            "f" to (0 until 25_000).joinToString("\n") { "v${(it * 104_729) % 41}" },
        ).mapKeys { (k, _) -> k.repeat(64) }
        Files.createDirectories(ClaudePaths.storeDir(session).resolve("blobs"))
        blobs.forEach { (h, text) -> Files.writeString(ClaudePaths.blobPath(session, h), text) }
        val e = "e".repeat(64); val f = "f".repeat(64)
        assertTrue("control: the hard block is under the cap", blobs.getValue(e).length + blobs.getValue(f).length <= com.cellobservatory.observatory.ui.DiffPreviews.MAX_COMPARE_CHARS)
        assertTrue("control: the platform's comparison gives up on the hard block", runCatching {
            com.intellij.diff.comparison.ComparisonManager.getInstance().compareLines(blobs.getValue(e), blobs.getValue(f),
                com.intellij.diff.comparison.ComparisonPolicy.DEFAULT, com.intellij.openapi.progress.EmptyProgressIndicator())
        }.exceptionOrNull() is com.intellij.diff.comparison.DiffTooBigException)
        val pairs = listOf("c" to "d", "e" to "f") + List(10) { "a" to "b" }
        val specs = pairs.mapIndexed { i, (x, y) ->
            val file = dir.resolve("files/$i.svg").toString()
            ReviewAllSpec(EditRecord(i + 1, (i + 1).toLong(), "Edit", file, x.repeat(64), y.repeat(64), "pending"), file, 0)
        }
        Files.writeString(ClaudePaths.logPath(session), specs.joinToString("\n") { """{"id":${it.rec.id},"ts":${it.rec.ts},"tool":"Edit","file":"${it.rec.file}","beforeBlob":"${it.rec.beforeBlob}","afterBlob":"${it.rec.afterBlob}","status":"pending"}""" })
        val editor = ReviewAllEditor(project, ReviewAllVirtualFile(session, specs, "${specs.size} change(s)"))
        try {
            pump { buttons(editor.component as Container).count { it.text == "✓ Keep" } == 10 }
            val root = editor.component as Container
            val labels = all(root, javax.swing.JLabel::class.java).map { it.text ?: "" }
            assertFalse("the page loads: $labels", labels.any { it.startsWith("Could not read this page") })
            val panes = all(root, javax.swing.JEditorPane::class.java).map { it.document.getText(0, it.document.length).replace('\u00a0', ' ') }
            assertEquals("both large blocks point to their full diff", 2, panes.count { it.contains("too large to preview here") })
            assertTrue("the other blocks preview their changes", panes.count { it.contains("let v0 = 0;") } >= 8)
        } finally { Disposer.dispose(editor); ClaudePaths.configDirOverride = old; dir.toFile().deleteRecursively() }
    }
}

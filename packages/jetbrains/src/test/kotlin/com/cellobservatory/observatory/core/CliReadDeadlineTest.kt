package com.cellobservatory.observatory.core

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.concurrent.TimeUnit

class CliReadDeadlineTest {
    @get:Rule val tmp = TemporaryFolder()

    private fun fakeOak(mode: String, dir: File): Process =
        ProcessBuilder("node", File("../../test/fixtures/slow-oak.cjs").absolutePath, mode, dir.path).start()

    @Test
    fun queryWorkerDrainsLateAnswerAndServesThirdRead() {
        val dir = tmp.newFolder()
        val children = mutableListOf<Process>()
        val serve = QueryServe.forTest({ "fixture" }, { fakeOak("serve", dir).also(children::add) }, 10_000)
        try {
            assertNull(serve.ask("sessions", emptyMap(), 80))
            assertTrue("soft deadline keeps worker alive", children.single().isAlive)
            assertNull(serve.ask("sessions", emptyMap(), 80))
            dir.resolve("release").writeText("")
            val waitUntil = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
            while (!dir.resolve("answered").exists() && System.nanoTime() < waitUntil) Thread.sleep(20)
            assertTrue("fake wrote its late reply", dir.resolve("answered").exists())
            // Let the separate stdout reader queue the already-written line.
            Thread.sleep(300)
            assertEquals(2, serve.ask("sessions", emptyMap(), 3_000)?.get("count")?.asInt)
            assertEquals(1, children.size)
            assertEquals(1, serve.answered)
        } finally {
            serve.dispose()
            children.forEach { it.destroyForcibly() }
        }
    }

    @Test
    fun queryWorkerKillsWedgeAtHardCapWithoutAnotherRead() {
        val dir = tmp.newFolder()
        val child = fakeOak("serve", dir)
        val serve = QueryServe.forTest({ "fixture" }, { child }, 2_000)
        try {
            assertNull(serve.ask("sessions", emptyMap(), 80))
            assertTrue(child.isAlive)
            assertTrue("hard cap ends the process", child.waitFor(10, TimeUnit.SECONDS))
        } finally {
            serve.dispose()
            child.destroyForcibly()
        }
    }

    @Test
    fun oneShotReadFinishesCacheAfterTimeoutAndDeduplicatesRefreshes() {
        val dir = tmp.newFolder()
        val children = mutableListOf<Process>()
        val reads = CliReadDeadline(10_000)
        fun read(timeout: Int) = reads.run(listOf("views", dir.path), timeout) { fakeOak("once", dir).also(children::add) }
        try {
            assertEquals("oak timed out after 80ms", read(80).stderr)
            assertTrue("soft deadline keeps worker alive", children.single().isAlive)
            assertFalse(read(80).ok)
            assertEquals(1, children.size)
            dir.resolve("release").writeText("")
            assertTrue(children.single().waitFor(5, TimeUnit.SECONDS))
            assertTrue(dir.resolve("cache").exists())
            assertTrue(read(3_000).stdout.contains("\"warm\":true"))
            assertEquals(2, children.size)
        } finally {
            children.forEach { it.destroyForcibly() }
        }
    }

    @Test
    fun oneShotReadKillsWedgeAtHardCap() {
        val dir = tmp.newFolder()
        val child = fakeOak("once", dir)
        try {
            val result = CliReadDeadline(2_000).run(listOf("views"), 80) { child }
            assertFalse(result.ok)
            assertTrue(child.isAlive)
            assertTrue("hard cap ends the process", child.waitFor(10, TimeUnit.SECONDS))
        } finally {
            child.destroyForcibly()
        }
    }
}

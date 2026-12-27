package com.cellobservatory.observatory.platform

import com.cellobservatory.observatory.core.ObservatoryCli
import com.cellobservatory.observatory.services.ObservatoryService
import com.cellobservatory.observatory.ui.tour.TourController
import com.intellij.openapi.application.ApplicationManager
import java.io.File

/**
 * Drives the REAL demo and the REAL guided tour inside a headless IDE — replay, every step, the actions a
 * step performs, and teardown — so the interactive feature can be verified without a human at a screen.
 *
 * It runs the actual `oak` CLI against a throwaway HOME, so the store, the transcripts and
 * the tour script are all genuine; nothing here is a stub. Skipped (not failed) when the CLI is not on
 * PATH, because that is an environment fact, not a defect — but it says so loudly rather than passing
 * silently, since a test that quietly tests nothing is worse than no test.
 */
class DemoTourDriveTest : ObservatoryPlatformTestCase() {

    private lateinit var home: File
    private lateinit var work: File
    private var prevHome: String? = null

    private fun cliOnPath(): Boolean = runCatching {
        ProcessBuilder("oak", "--version").start().waitFor() == 0
    }.getOrDefault(false)

    override fun setUp() {
        super.setUp()
        home = File(System.getProperty("java.io.tmpdir"), "obs-uitest-home-${System.nanoTime()}")
        work = File(System.getProperty("java.io.tmpdir"), "obs-uitest-ws-${System.nanoTime()}")
        home.mkdirs(); work.mkdirs()
    }

    override fun tearDown() {
        try {
            if (work.isDirectory) runCatching {
                ProcessBuilder("oak", "demo", "--clean").directory(work)
                    .also { it.environment()["HOME"] = home.absolutePath }.start().waitFor()
            }
            home.deleteRecursively(); work.deleteRecursively()
        } finally {
            super.tearDown()
        }
    }

    /** The whole interactive path: replay a demo, walk every tour step, and confirm nothing throws and
     *  each step actually resolves the control it names. */
    fun testTheTourWalksEveryStepAgainstARealDemo() {
        if (!cliOnPath()) {
            println("SKIPPED DemoTourDriveTest: `oak` is not on PATH in this environment")
            return
        }
        // The script itself comes from core, over the CLI — the same list both editors render.
        val steps = ObservatoryCli.demoTour(work.absolutePath, essentials = false)
        assertTrue("the CLI returned a tour script", steps.isNotEmpty())

        val tour = TourController.getInstance(project)
        // Walk EVERY step for real. Any step that throws — an unrecognized view, an anchor resolving
        // against a component that is not there, an action with no session behind it — fails here, which
        // is the whole point: this is the only test in the repo that executes the tour's own code.
        ApplicationManager.getApplication().invokeAndWait { tour.driveForTest(steps) }
        assertTrue("the tour is running after being driven", tour.running)
        // NOTE — what this test cannot see: `BasePlatformTestCase` registers NONE of the plugin's
        // declared tool windows (verified: all three come back null here), so whether the tour's window
        // actually appears is beyond it. `running` is only an index, so everything below would pass with
        // nothing on screen. That gap is covered instead by making the controller SAY so when it cannot
        // open its window, rather than running invisibly — see TourController.ensureToolWindow.
        for (i in 1 until steps.size) {
            ApplicationManager.getApplication().invokeAndWait { tour.next() }
            assertTrue("still running at step ${i + 1}/${steps.size} (${steps[i].id})", tour.running)
        }
        // Past the last step the tour finishes rather than throwing or wrapping.
        ApplicationManager.getApplication().invokeAndWait { tour.next() }
        assertFalse("the tour ended after its last step", tour.running)
    }

    /** Run [cond] on the EDT until it holds, letting the CLI runs and their invokeLater callbacks land meanwhile. */
    private fun waitFor(what: String, timeoutMs: Long = 60_000, cond: () -> Boolean) {
        val app = ApplicationManager.getApplication()
        val until = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < until) {
            var ok = false
            if (app.isDispatchThread) {
                com.intellij.testFramework.PlatformTestUtil.dispatchAllInvocationEventsInIdeEventQueue()
                ok = cond()
            } else app.invokeAndWait { ok = cond() }
            if (ok) return
            Thread.sleep(50)
        }
        fail("timed out waiting for $what")
    }

    /** Replay a demo and put it under review, as the tour does. */
    private fun replayDemo(): String {
        val replay = ProcessBuilder("oak", "demo", "--fast", "--no-fleet").directory(work).redirectErrorStream(true).start()
        val said = replay.inputStream.bufferedReader().readText()
        assertEquals("the replay ran: $said", 0, replay.waitFor())
        val demo = ObservatoryCli.demoSessionFrom(said)
        assertNotNull("the replay named its session: $said", demo)
        ObservatoryService.getInstance(project).demoSessionOverride = demo
        return demo!!
    }

    /** Every dialog shown from here on, held open until something closes it. A headless IDE's own show() closes a dialog at
     *  once, so without this each one reads as closed whether or not the tour closed it. */
    private fun holdWindowsOpen(): MutableList<com.intellij.openapi.ui.DialogWrapper> {
        val windows = mutableListOf<com.intellij.openapi.ui.DialogWrapper>()
        com.intellij.ui.UiInterceptors.registerPersistent(testRootDisposable,
            object : com.intellij.ui.UiInterceptors.PersistentUiInterceptor<com.intellij.openapi.ui.DialogWrapper>(com.intellij.openapi.ui.DialogWrapper::class.java) {
                override fun shouldIntercept(dialog: com.intellij.openapi.ui.DialogWrapper) = true
                override fun doIntercept(dialog: com.intellij.openapi.ui.DialogWrapper, at: com.intellij.ui.awt.RelativePoint?) { windows += dialog }
            })
        return windows
    }

    /** The 0.13.0 trace stops against a real demo: the tracelet and the saved trace open and close with their steps, and
     *  the export writes only into the demo's scratch folder, which `demo --clean` (Exit Demo) removes. */
    fun testTheTraceStopsActOnTheDemoAndCleanUp() {
        if (!cliOnPath()) {
            println("SKIPPED DemoTourDriveTest: `oak` is not on PATH in this environment")
            return
        }
        val demo = replayDemo()
        holdWindowsOpen()
        val steps = ObservatoryCli.demoTour(work.absolutePath, essentials = false)
        val ids = steps.map { it.id }
        val tour = TourController.getInstance(project)
        val app = ApplicationManager.getApplication()
        fun goTo(id: String) = app.invokeAndWait {
            tour.driveForTest(steps)
            repeat(ids.indexOf(id)) { tour.next() }
        }
        goTo("tracelet")
        waitFor("the tracelet stop") { tour.autoStateForTest() != "waiting" }
        app.invokeAndWait { assertEquals("satisfied", tour.autoStateForTest()) }
        val traceletWindow = tour.dialogsForTest().single()
        assertTrue("it shows the tracelet window", traceletWindow is com.cellobservatory.observatory.ui.TraceletDialog)
        assertFalse("open while its step is shown", traceletWindow.isDisposed)
        app.invokeAndWait { tour.next() }
        assertTrue("moving on closes it", traceletWindow.isDisposed)

        val file = com.cellobservatory.observatory.core.ClaudePaths.demoTracePath(demo)!!.toFile()
        assertFalse(file.exists())
        goTo("export-trace")
        waitFor("the export stop") { tour.autoStateForTest() != "waiting" }
        app.invokeAndWait { assertEquals("satisfied", tour.autoStateForTest()) }
        assertTrue("the trace is saved in the demo's scratch folder", file.isFile && file.readText().contains("\"oak-trace\""))
        app.invokeAndWait { tour.next() } // the open stop
        waitFor("the open stop") { tour.autoStateForTest() != "waiting" }
        app.invokeAndWait { assertEquals("satisfied", tour.autoStateForTest()) }
        val traceWindow = tour.dialogsForTest().single()
        assertTrue("it shows the trace file read-only", traceWindow is com.cellobservatory.observatory.ui.TraceFileDialog)
        assertFalse(traceWindow.isDisposed)
        app.invokeAndWait { tour.stop() }
        assertTrue("ending the tour closes it", traceWindow.isDisposed)

        val clean = ProcessBuilder("oak", "demo", "--clean").directory(work).start()
        clean.waitFor()
        assertFalse("Exit Demo removes the saved trace", file.exists())
    }

    /** A reader who moves on, or ends the tour, while a trace stop still waits on its CLI: the window that opens late closes at
     *  once, and its verdict is not the new step's. */
    fun testMovingOnWhileATraceStopRunsClosesItsLateWindow() {
        if (!cliOnPath()) {
            println("SKIPPED DemoTourDriveTest: `oak` is not on PATH in this environment")
            return
        }
        val demo = replayDemo()
        val steps = ObservatoryCli.demoTour(work.absolutePath, essentials = false)
        val ids = steps.map { it.id }
        val tour = TourController.getInstance(project)
        val app = ApplicationManager.getApplication()
        val windows = holdWindowsOpen()
        var saves = 0
        project.messageBus.connect(testRootDisposable).subscribe(com.intellij.notification.Notifications.TOPIC, object : com.intellij.notification.Notifications {
            override fun notify(n: com.intellij.notification.Notification) { if (n.content.startsWith("Saved the session trace")) saves++ }
        })
        /** Show [stop], and [leave] it before its CLI run lands. The click is queued first: a headless IDE runs a background
         *  task inside the call that starts it, dispatching events meanwhile, so a click made after the call would be late. */
        fun leaveWhileItRuns(stop: String, leave: () -> Unit) {
            var state: String? = null
            app.invokeAndWait {
                tour.driveForTest(steps)
                repeat(ids.indexOf(stop) - 1) { tour.next() }
                windows.clear()
                saves = 0
                app.invokeLater({ state = tour.autoStateForTest(); leave() }, com.intellij.openapi.application.ModalityState.any())
                tour.next()
            }
            waitFor("the click on $stop") { state != null }
            assertEquals("$stop was still running its CLI", "waiting", state)
        }
        // For the next step, which has no action and so no verdict of its own.
        leaveWhileItRuns("tracelet") { tour.next() }
        waitFor("the late tracelet window") { windows.isNotEmpty() }
        app.invokeAndWait {
            assertTrue(windows.single() is com.cellobservatory.observatory.ui.TraceletDialog)
            assertTrue("the late window is closed at once", windows.single().isDisposed)
            assertTrue("and not held for the step shown", tour.dialogsForTest().isEmpty())
            assertNull("nor is its verdict that step's", tour.autoStateForTest())
        }
        // For the step before it, which has none either.
        leaveWhileItRuns("export-trace") { tour.back() }
        waitFor("the late export") { saves == 1 }
        app.invokeAndWait { assertNull("a late save is not the shown step's", tour.autoStateForTest()) }
        assertTrue(com.cellobservatory.observatory.core.ClaudePaths.demoTracePath(demo)!!.toFile().isFile)
        // By ending the tour.
        leaveWhileItRuns("open-trace") { tour.stop() }
        fun traces() = windows.filterIsInstance<com.cellobservatory.observatory.ui.TraceFileDialog>()
        waitFor("the late trace window") { traces().isNotEmpty() }
        app.invokeAndWait {
            assertTrue("ending the tour closes it too", traces().single().isDisposed)
            assertTrue(tour.dialogsForTest().isEmpty())
        }
    }

    /** The demo's own contract: a replay leaves a demo session, and `--clean` removes every trace. */
    fun testDemoReplayAndCleanupAreCompleteFromInsideTheIde() {
        if (!cliOnPath()) {
            println("SKIPPED DemoTourDriveTest: `oak` is not on PATH in this environment")
            return
        }
        fun cli(vararg args: String): String {
            val pb = ProcessBuilder(listOf("oak") + args).directory(work).redirectErrorStream(true)
            pb.environment()["HOME"] = home.absolutePath
            val p = pb.start()
            val out = p.inputStream.bufferedReader().readText()
            p.waitFor()
            return out
        }
        cli("demo", "--fast")
        assertTrue("the replay seeded and marked its workspace",
            File(work, "observatory-demo/.observatory-demo").exists())
        val sessions = cli("sessions", "--json")
        assertTrue("a demo session is recorded", sessions.contains("demo-"))
        cli("demo", "--clean")
        assertFalse("clean removed the demo workspace", File(work, "observatory-demo").exists())
        assertFalse("clean removed the demo session", cli("sessions", "--json").contains("demo-"))
    }
}

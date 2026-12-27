package com.cellobservatory.observatory.platform

import com.cellobservatory.observatory.core.ClaudePaths
import com.cellobservatory.observatory.core.ObservatoryCli
import com.cellobservatory.observatory.core.StoreReader
import com.cellobservatory.observatory.services.ObservatoryService
import com.cellobservatory.observatory.settings.ObservatorySettings
import com.cellobservatory.observatory.ui.ReviewOps
import com.intellij.openapi.progress.EmptyProgressIndicator
import com.intellij.openapi.util.SystemInfo
import com.intellij.util.ui.UIUtil
import java.io.File
import java.nio.file.Files
import java.util.concurrent.TimeUnit

/**
 * A session's trace and summary, exported from the machine the session is on, with a deadline that outlasts the CLI's
 * own (a forwarded export may take ten minutes) and a Cancel; a trace file opened with `oak open`; the chooser's copy
 * items; and a copy oak sync fetched, which reads here and refuses every decision before any CLI run.
 */
class TraceExportTest : ObservatoryPlatformTestCase() {
    private lateinit var dir: File
    private var oldBin: String? = null
    private var oldPin: String? = null

    override fun setUp() {
        super.setUp()
        dir = Files.createTempDirectory("oak-trace-export").toFile()
        ClaudePaths.configDirOverride = dir.toPath()
        oldBin = ObservatorySettings.instance.state.observatoryBin
        oldPin = ObservatorySettings.instance.state.session
        // Not `oak`: in the config dir, that is OAK's own folder since 0.13.0.
        ObservatorySettings.instance.state.observatoryBin = File(dir, "oak-stub").apply {
            writeText("""#!/bin/sh
printf '%s | deadline=%s\n' "${'$'}*" "${'$'}OAK_MACHINE_TIMEOUT_MS" >> '${dir.path}/calls'
case "${'$'}*" in
  *missing*) echo 'oak: no session missing on lab-a' >&2; exit 1;;
  *slow*) sleep 30;;
  'export --preview'*) printf '{"counts":{"edits":1},"sizeBytes":10,"dropped":[],"secrets":[],"errors":[]}';;
  'summary'*) printf '# Review summary\n';;
  'open --json -- '*) printf '{"source":{"kind":"trace-file","path":"x"},"files":[],"edits":[]}';;
  *) printf '{"kept":1}';;
esac
""")
            setExecutable(true)
        }.path
    }

    override fun tearDown() {
        try {
            ObservatorySettings.instance.state.observatoryBin = oldBin
            ObservatorySettings.instance.state.session = oldPin
            ObservatoryService.getInstance(project).refresh()
            ClaudePaths.configDirOverride = null
            dir.deleteRecursively()
        } finally { super.tearDown() }
    }

    private fun <T> offEdt(f: () -> T): T = com.intellij.openapi.application.ApplicationManager.getApplication().executeOnPooledThread<T> { f() }.get(60, TimeUnit.SECONDS)
    private fun calls() = File(dir, "calls").takeIf { it.exists() }?.readLines().orEmpty()

    fun testExportTraceAndOpenTraceFileAreActions() {
        val am = com.intellij.openapi.actionSystem.ActionManager.getInstance()
        assertTrue(am.getAction("ClaudeObservatory.ExportTrace") is com.cellobservatory.observatory.actions.ExportTraceAction)
        assertTrue(am.getAction("ClaudeObservatory.OpenTraceFile") is com.cellobservatory.observatory.actions.OpenTraceFileAction)
        assertTrue(am.getAction("ClaudeObservatory.ExportSummary") is com.cellobservatory.observatory.actions.ExportReviewSummaryAction)
        // …reached from menus, not only Find Action: Tools > OAK, and the Traces window's options menu.
        val ids = listOf("ClaudeObservatory.ShowTracelet", "ClaudeObservatory.ExportTrace", "ClaudeObservatory.ExportSummary", "ClaudeObservatory.OpenTraceFile")
        val menu = com.cellobservatory.observatory.ui.ObservatoryToolWindowFactory.traceActions() as com.intellij.openapi.actionSystem.DefaultActionGroup
        assertEquals(ids, menu.childActionsOrStubs.map { am.getId(it) })
        val tools = am.getAction("ToolsMenu") as com.intellij.openapi.actionSystem.DefaultActionGroup
        assertTrue("Tools has the OAK menu", tools.childActionsOrStubs.any { am.getId(it) == "ClaudeObservatory.TraceMenu" })
    }

    fun testTheTracesWindowOptionsMenuIsTheTraceActions() {
        // The headless window drops gear actions (its setAdditionalGearActions is empty), so the factory builds into a
        // window that records them and hands everything else to the real one.
        val window = com.intellij.openapi.wm.ToolWindowManager.getInstance(project).registerToolWindow("Observatory Traces (gear)") {}
        var gear: com.intellij.openapi.actionSystem.ActionGroup? = null
        val recording = java.lang.reflect.Proxy.newProxyInstance(javaClass.classLoader, arrayOf(com.intellij.openapi.wm.ToolWindow::class.java)) { _, method, args ->
            if (method.name == "setAdditionalGearActions") { gear = args[0] as com.intellij.openapi.actionSystem.ActionGroup; null }
            else method.invoke(window, *(args ?: emptyArray()))
        } as com.intellij.openapi.wm.ToolWindow
        com.cellobservatory.observatory.ui.ObservatoryToolWindowFactory().createToolWindowContent(project, recording)
        assertSame("the Traces window's options menu (⋮) is the trace actions", com.cellobservatory.observatory.ui.ObservatoryToolWindowFactory.traceActions(), gear)
        assertEquals("Review and File History are built into the same window", listOf("Review", "File History"), window.contentManager.contents.map { it.displayName })
    }

    fun testAForwardedExportOrSummaryGetsADeadlineThatFitsIt() {
        assertEquals(600_000, ObservatoryCli.machineTimeoutMs(listOf("export")))
        assertEquals(120_000, ObservatoryCli.machineTimeoutMs(listOf("summary")))
        assertEquals(180_000, ObservatoryCli.machineTimeoutMs(listOf("install-extensions")))
        assertEquals(45_000, ObservatoryCli.machineTimeoutMs(listOf("views")))
        val env = ObservatoryCli.commandLine(ObservatoryCli.exportArgs("same-id", "lab-a"), null).environment
        assertEquals("the CLI's own 600 s budget, not the 45 s a view gets", "600000", env["OAK_MACHINE_TIMEOUT_MS"])
        assertNull("a local export is not forwarded", ObservatoryCli.commandLine(ObservatoryCli.exportArgs("same-id", null), null).environment["OAK_MACHINE_TIMEOUT_MS"])
    }

    fun testExportSummaryAndOpenRunAsTheCliExpectsAndAFailureSaysWhy() {
        if (SystemInfo.isWindows) return // the stub oak is a POSIX script
        val ok = offEdt {
            listOf(
                ObservatoryCli.runCancellable(ObservatoryCli.exportArgs("same-id", "lab-a"), null, EmptyProgressIndicator()),
                ObservatoryCli.runCancellable(ObservatoryCli.exportArgs("same-id", "lab-a", "/work/out/trace.json"), null, EmptyProgressIndicator()),
                ObservatoryCli.runCancellable(ObservatoryCli.exportArgs("same-id", null), null, EmptyProgressIndicator()),
                ObservatoryCli.runCancellable(ObservatoryCli.summaryArgs("same-id", "lab-a"), null, EmptyProgressIndicator()),
                ObservatoryCli.runCancellable(ObservatoryCli.openTraceArgs("-starts-with-a-dash.json"), null, EmptyProgressIndicator()),
            )
        }
        assertTrue(ok.joinToString("\n") { "exit ${it.exitCode}: ${it.stderr}" }, ok.all { it.ok })
        assertEquals(listOf(
            "export --preview --json --session same-id --machine lab-a | deadline=600000",
            "export --out /work/out/trace.json --session same-id --machine lab-a | deadline=600000",
            "export --preview --json --session same-id | deadline=",
            "summary --markdown --session same-id --machine lab-a | deadline=120000",
            "open --json -- -starts-with-a-dash.json | deadline=",
        ), calls().filter { it.substringBefore(' ') in setOf("export", "summary", "open") }) // not the project's own polls (views, multitask), which may run meanwhile
        assertNotNull(com.cellobservatory.observatory.model.TraceParser.preview(ok[0].stdout))
        assertNotNull(com.cellobservatory.observatory.model.TraceParser.file(ok[4].stdout))
        val failed = offEdt { ObservatoryCli.runCancellable(ObservatoryCli.exportArgs("missing", "lab-a"), null, EmptyProgressIndicator()) }
        assertFalse(failed.ok)
        assertEquals("oak: no session missing on lab-a", ObservatoryCli.failureMessage(failed.stdout, failed.stderr, "fallback"))
    }

    /** The tour's trace is in the demo's scratch folder: an editor opened on it, kept through Exit Demo and saved, would write
     *  it there again. A trace saved where the reader chose still offers Open. */
    fun testOnlyAnExportTheReaderPlacedOffersOpen() {
        if (SystemInfo.isWindows) return
        val saved = mutableListOf<com.intellij.notification.Notification>()
        project.messageBus.connect(testRootDisposable).subscribe(com.intellij.notification.Notifications.TOPIC, object : com.intellij.notification.Notifications {
            override fun notify(n: com.intellij.notification.Notification) { if (n.content.startsWith("Saved the session trace")) saved += n }
        })
        fun waitForSaved(count: Int) {
            val until = System.currentTimeMillis() + 30_000
            while (saved.size < count && System.currentTimeMillis() < until) { UIUtil.dispatchAllInvocationEvents(); Thread.sleep(50) }
            assertEquals(count, saved.size)
        }
        var done: Boolean? = null
        ReviewOps.exportDemoTrace(project, "demo-0123abcd", File(dir, "demo.json")) { done = it }
        waitForSaved(1)
        assertEquals(true, done)
        assertTrue("it says where the trace is", saved[0].content.contains(File(dir, "demo.json").path))
        assertEquals("the tour's export opens nothing", emptyList<String>(), saved[0].actions.map { it.templateText })
        val preview = com.cellobservatory.observatory.model.TraceParser.preview("""{"counts":{"edits":1},"sizeBytes":10,"dropped":[],"secrets":[],"errors":[]}""")!!
        ReviewOps::class.java.declaredMethods.single { it.name == "saveTrace" }.apply { isAccessible = true }
            .invoke(ReviewOps, project, "own-session-0003", null, File(dir, "own.json"), preview, null)
        waitForSaved(2)
        assertEquals("control: the reader's own export does", listOf("Open"), saved[1].actions.map { it.templateText })
    }

    fun testCancelStopsTheRun() {
        if (SystemInfo.isWindows) return
        val indicator = EmptyProgressIndicator()
        val started = System.nanoTime()
        val r = offEdt {
            Thread { Thread.sleep(500); indicator.cancel() }.start()
            ObservatoryCli.runCancellable(ObservatoryCli.exportArgs("slow", "lab-a"), null, indicator)
        }
        val ms = (System.nanoTime() - started) / 1_000_000
        assertFalse(r.ok)
        assertEquals("stopped", r.stderr)
        assertTrue("stopped in ${ms}ms, not at the stub's 30 s", ms < 10_000)
    }

    fun testTheChooserCopiesTheFullIdAndThisMachinesStorePathOnly() {
        val id = "own-session-0001"
        assertEquals(listOf("Copy session id" to id), ReviewOps.sessionCopyItems(id, local = true))
        Files.createDirectories(ClaudePaths.storeDir(id))
        assertEquals(listOf("Copy session id" to id, "Copy tracelet path" to ClaudePaths.storeDir(id).toString()), ReviewOps.sessionCopyItems(id, local = true))
        assertEquals("another machine's row: its id only", listOf("Copy session id" to id), ReviewOps.sessionCopyItems(id, local = false))
    }

    fun testAFetchedCopyReadsHereAndRefusesDecisionsBeforeAnyCliRun() {
        if (SystemInfo.isWindows) return
        val copy = "fetched-copy-0001"
        val replica = ClaudePaths.rootDir().resolve("sync").resolve("replicas").resolve("abcdefabcdef").resolve(copy)
        Files.createDirectories(replica.resolve("blobs"))
        Files.writeString(replica.resolve("blobs").resolve("b".repeat(64)), "after\n")
        Files.writeString(replica.resolve("log.jsonl"), """{"id":1,"ts":1,"tool":"Edit","file":"/work/project/a.txt","beforeBlob":null,"afterBlob":"${"b".repeat(64)}","status":"pending"}""" + "\n")
        Files.createDirectories(ClaudePaths.rootDir().resolve("sync").resolve("index"))
        Files.writeString(ClaudePaths.rootDir().resolve("sync").resolve("index").resolve("abcdefabcdef.json"), """{"label":"lab-b","savedAt":1,"inventory":{}}""")
        // oak sync fetch brings the transcript to its place too, which keeps the pin.
        Files.createDirectories(dir.toPath().resolve("projects").resolve("-work-project"))
        Files.writeString(dir.toPath().resolve("projects").resolve("-work-project").resolve("$copy.jsonl"), "{}\n")

        assertEquals(1, StoreReader.readLog(copy).size)
        assertEquals("after\n", StoreReader.readBlob(copy, "b".repeat(64)))
        assertEquals("lab-b", ClaudePaths.sessionReplica(copy)?.machine)

        val service = ObservatoryService.getInstance(project)
        ObservatorySettings.instance.state.session = copy
        service.refresh()
        assertEquals(copy, service.currentSession())
        assertEquals(1, service.log().size)
        assertEquals(" · copy from lab-b · read-only", service.machineSuffix())
        assertEquals("a fetched copy has no tracelet folder of its own here", listOf("Copy session id" to copy), ReviewOps.sessionCopyItems(copy, local = true))

        assertTrue(ReviewOps.refuseOnCopy(project, copy))
        ReviewOps.keepAll(project, copy)
        ReviewOps.clearResolved(project, copy, 1)
        ReviewOps.undoAllInSession(project, copy)
        val until = System.currentTimeMillis() + 2_000
        while (System.currentTimeMillis() < until) { UIUtil.dispatchAllInvocationEvents(); Thread.sleep(50) }
        val decisions = Regex("^(keep|undo|redo|resolve|clean) ")
        assertEquals("no decision reaches the CLI, and no dialog asks first", emptyList<String>(), calls().filter { decisions.containsMatchIn(it) })

        // Control: this machine's own session runs the same keep.
        val own = "own-session-0002"
        Files.createDirectories(ClaudePaths.storeDir(own))
        Files.writeString(ClaudePaths.storeDir(own).resolve("log.jsonl"), """{"id":1,"ts":1,"tool":"Edit","file":"/work/project/b.txt","beforeBlob":null,"afterBlob":null,"status":"pending"}""" + "\n")
        assertFalse(ReviewOps.refuseOnCopy(project, own))
        ReviewOps.keepAll(project, own)
        val end = System.currentTimeMillis() + 10_000
        while (calls().none { it.startsWith("keep --all --session $own") } && System.currentTimeMillis() < end) { UIUtil.dispatchAllInvocationEvents(); Thread.sleep(50) }
        assertTrue(calls().toString(), calls().any { it.startsWith("keep --all --session $own") })

        // A session resumed here makes its own store folder: it is this machine's from then on.
        Files.createDirectories(ClaudePaths.storeDir(copy))
        assertNull(ClaudePaths.sessionReplica(copy))
        service.refresh()
        assertEquals("", service.machineSuffix())
    }
}

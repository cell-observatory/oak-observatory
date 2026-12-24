package com.cellobservatory.observatory.platform

import com.cellobservatory.observatory.core.ClaudePaths
import com.cellobservatory.observatory.core.ObservatoryCli
import com.cellobservatory.observatory.model.SessionRow
import com.cellobservatory.observatory.model.TraceletParser
import com.cellobservatory.observatory.settings.ObservatorySettings
import com.cellobservatory.observatory.ui.EditsTreePanel
import com.cellobservatory.observatory.ui.ReviewOps
import com.cellobservatory.observatory.ui.TimelineSessionAction
import com.cellobservatory.observatory.ui.TraceletDialog
import com.intellij.notification.Notification
import com.intellij.notification.Notifications
import com.intellij.openapi.actionSystem.ActionGroup
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.DefaultActionGroup
import com.intellij.openapi.actionSystem.impl.ActionToolbarImpl
import com.intellij.openapi.actionSystem.impl.SimpleDataContext
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.util.SystemInfo
import com.intellij.testFramework.PlatformTestUtil
import com.intellij.util.ui.UIUtil
import java.awt.Container
import java.awt.event.ActionEvent
import java.io.File
import java.nio.file.Files
import javax.swing.JList

/**
 * Show Tracelet: the action and where it is offered, the view's five sections over `oak tracelet --session <id> --json`
 * (a stub CLI), its three ways out (the trace, Export Trace, the folder), and its reads: off the EDT, one at a time, every
 * few seconds while it is open and never after, a failed one saying why and keeping what was read.
 */
class TraceletViewTest : ObservatoryPlatformTestCase() {
    private lateinit var cfg: File
    private lateinit var bin: File
    private var oldBin: String? = null
    private var oldPin: String? = null
    private lateinit var realOpen: (File) -> Unit
    private val opened = mutableListOf<File>()
    private val said = mutableListOf<String>()

    private fun view(session: String, edits: Int, dir: String?, copy: String? = null) = """{"session":"$session","dir":${dir?.let { "\"$it\"" } ?: "null"},"limit":200,"sections":{
        "activity":{"entries":[{"ts":1760000001000,"kind":"prompt","label":"prompt","promptText":"tidy the fixture"}],"total":1,"truncated":0},
        "edits":{"entries":[${(1..edits).joinToString(",") { """{"id":$it,"ts":${1760000001000 + it},"tool":"Edit","file":"/work/project/f$it.txt","status":"pending"}""" }}],"total":$edits,"truncated":0},
        "logs":{"entries":[],"total":0,"truncated":0},
        "versions":{"entries":[],"total":0,"truncated":0},
        "sync":{"copy":${copy?.let { """{"machine":"$it","host":"abcdef012345"}""" } ?: "null"},"generation":null,"generationMarked":false,"lastSyncMs":null}}}"""

    override fun setUp() {
        super.setUp()
        cfg = Files.createTempDirectory("oak-tracelet-cfg").toFile()
        bin = Files.createTempDirectory("oak-tracelet-bin").toFile()
        ClaudePaths.configDirOverride = cfg.toPath()
        val st = ObservatorySettings.instance.state
        oldBin = st.observatoryBin
        oldPin = st.session
        st.session = null
        val q = "'${bin.path}"
        st.observatoryBin = File(bin, "oak-stub").apply {
            writeText("""#!/bin/sh
printf '%s\n' "${'$'}*" >> $q/calls'
[ -f $q/slow' ] && sleep 2
case "${'$'}*" in
  'tracelet --session s-gone --json') echo 'oak: no session s-gone on this machine: no tracelet, transcript or copy oak sync fetched' >&2; exit 1;;
  'tracelet --session '*) if [ -f $q/fail' ]; then echo 'oak: the tracelets folder is busy' >&2; exit 1; fi; cat $q/next.json';;
  'tracelet --json') printf '{"dir":"/work/home/.claude/oak","moved":false,"default":"/work/home/.claude/oak"}';;
  'tracelet --move '*|'tracelet --default') echo moved;;
  *) printf 'not json';;
esac
""")
            setExecutable(true)
        }.path
        File(bin, "next.json").writeText(view("s-view", 2, null))
        realOpen = ReviewOps.openFolder
        ReviewOps.openFolder = { opened += it }
        project.messageBus.connect(testRootDisposable).subscribe(Notifications.TOPIC, object : Notifications {
            override fun notify(notification: Notification) { said += notification.content }
        })
    }

    override fun tearDown() {
        try {
            ReviewOps.openFolder = realOpen
            val st = ObservatorySettings.instance.state
            st.observatoryBin = oldBin
            st.session = oldPin
            ClaudePaths.configDirOverride = null
            cfg.deleteRecursively()
            bin.deleteRecursively()
        } finally { super.tearDown() }
    }

    private fun calls() = File(bin, "calls").takeIf { it.exists() }?.readLines().orEmpty()

    private fun until(what: String, ms: Long = 15_000, ok: () -> Boolean) {
        val end = System.currentTimeMillis() + ms
        while (!ok() && System.currentTimeMillis() < end) { PlatformTestUtil.dispatchAllInvocationEventsInIdeEventQueue(); Thread.sleep(20) }
        assertTrue("$what (calls: ${calls()}, said: $said)", ok())
    }

    /** A tracelet view over [json]; its own reads every few seconds stopped unless [ticking], so a test sees only its own. */
    private fun dialog(json: String, ticking: Boolean = false): TraceletDialog = TraceletDialog(project, TraceletParser.parse(json)!!).also {
        Disposer.register(testRootDisposable, it.disposable)
        if (!ticking) it.timer.stop()
    }

    private fun click(a: javax.swing.Action) = a.actionPerformed(ActionEvent(this, ActionEvent.ACTION_PERFORMED, ""))

    fun testShowTraceletIsAnActionInToolsOak() {
        val am = ActionManager.getInstance()
        val action = am.getAction("ClaudeObservatory.ShowTracelet")
        assertTrue(action is com.cellobservatory.observatory.actions.ShowTraceletAction)
        assertEquals("OAK: Show Tracelet", action.templatePresentation.text)
        val menu = am.getAction("ClaudeObservatory.TraceMenu") as DefaultActionGroup
        assertEquals("first in Tools > OAK", "ClaudeObservatory.ShowTracelet", am.getId(menu.childActionsOrStubs.first()))
        assertEquals("OAK: Export Trace…", am.getAction("ClaudeObservatory.ExportTrace").templatePresentation.text)
        assertEquals("OAK: Clean Tracelets…", am.getAction("ClaudeObservatory.CleanStore").templatePresentation.text)
    }

    fun testTheViewShowsFiveSectionsReadOnlyAndItsThreeWaysOut() {
        if (SystemInfo.isWindows) return // the stub oak is a POSIX script
        val folder = Files.createDirectories(ClaudePaths.storeDir("s-view")).toFile()
        val d = dialog(view("s-view", 2, folder.path))
        assertEquals("Tracelet: session s-view", d.title)
        assertEquals(listOf("Activity (1)", "Edits (2)", "Logs (0)", "File versions (0)", "Sync"), (0 until d.tabs.tabCount).map { d.tabs.getTitleAt(it) })
        assertTrue(d.bodies[1].text, d.bodies[1].text.contains("#2  Edit  pending  /work/project/f2.txt"))
        assertTrue(d.bodies[0].text, d.bodies[0].text.contains("prompt     tidy the fixture"))
        assertEquals("Nothing recorded.", d.bodies[2].text)
        assertTrue(d.header.text, d.header.text.contains("Folder   ${folder.path}\n"))
        assertTrue("read-only", (d.bodies + d.header).none { it.isEditable })
        assertEquals(listOf("Open Trace", "Export Trace…", "Open Folder"), listOf(d.traceAction, d.exportAction, d.folderAction).map { it.getValue(javax.swing.Action.NAME) })

        assertTrue(d.folderAction.isEnabled)
        click(d.folderAction)
        assertEquals("the tracelet's folder", listOf(folder), opened)
        // The trace and Export Trace: the existing flows, for this session, here (the stub's answers are unreadable, so each
        // says so instead of opening a dialog).
        click(d.traceAction)
        until("the trace is built from the tracelet") { calls().contains("open --session s-view --json") && said.any { it.startsWith("Could not open the trace of s-view") } }
        click(d.exportAction)
        until("Export Trace previews this session's trace, here") { calls().contains("export --preview --json --session s-view") }

        val none = dialog(view("s-none", 0, null))
        assertFalse("no folder here: nothing to open", none.folderAction.isEnabled)
        assertTrue(none.header.text, none.header.text.contains("no tracelet folder on this machine"))
        val copy = dialog(view("s-copy", 1, "/work/home/.claude/oak/sync/replicas/abcdef012345/s-copy", copy = "lab-b"))
        assertEquals("Tracelet: session s-copy · copy from lab-b", copy.title)
        assertTrue(copy.header.text, copy.header.text.contains("A copy oak sync fetched from lab-b"))
    }

    fun testItReadsAgainEveryFewSecondsOffTheEdtOneAtATimeAndStopsWhenClosed() {
        if (SystemInfo.isWindows) return
        val d = dialog(view("s-view", 2, null), ticking = true)
        assertTrue("it reads again while open", d.timer.isRunning && d.timer.isRepeats)
        assertEquals(TraceletDialog.REFRESH_MS, d.timer.delay)
        assertTrue("at most every few seconds", TraceletDialog.REFRESH_MS in 1_000..5_000)
        d.timer.stop() // the reads below are the test's own

        File(bin, "next.json").writeText(view("s-view", 3, null))
        File(bin, "slow").writeText("")
        val started = System.nanoTime()
        d.refresh()
        d.refresh()
        d.refresh()
        val ms = (System.nanoTime() - started) / 1_000_000
        assertTrue("the read runs off the EDT: three asks returned in ${ms}ms, the stub takes 2 s", ms < 1_000)
        until("the new read is shown") { d.view.sections[1].total == 3 && d.tabs.getTitleAt(1) == "Edits (3)" }
        assertEquals("one read at a time", 1, calls().count { it == "tracelet --session s-view --json" })
        assertTrue(d.bodies[1].text.contains("#3  Edit  pending  /work/project/f3.txt"))

        File(bin, "slow").delete()
        File(bin, "fail").writeText("")
        d.refresh()
        until("a failed read says why") { d.header.text.contains("The last read failed: the tracelets folder is busy.") }
        assertEquals("and keeps what was read", 3, d.view.sections[1].total)

        d.timer.start()
        d.close(DialogWrapper.CANCEL_EXIT_CODE)
        assertFalse("closed, it reads no more", d.timer.isRunning)
    }

    fun testShowTraceletReadsOffTheEdtAndSaysWhyForASessionNotHere() {
        if (SystemInfo.isWindows) return
        File(bin, "slow").writeText("")
        val started = System.nanoTime()
        ReviewOps.showTracelet(project, "s-gone")
        val ms = (System.nanoTime() - started) / 1_000_000
        assertTrue("returned in ${ms}ms, the stub takes 2 s", ms < 1_000)
        until("the CLI's reason is said") { said.any { it == "Could not show the tracelet of s-gone — no session s-gone on this machine: no tracelet, transcript or copy oak sync fetched" } }
        assertEquals(listOf("tracelet --session s-gone --json"), calls().filter { it.startsWith("tracelet") })
        ReviewOps.showTracelet(project, null)
        until("no session, nothing to show") { said.any { it == "No session is selected, so there is no tracelet to show." } }
    }

    fun testShowTraceletOfASavedMachinesReviewedSessionSaysWhereItIs() {
        // 0.13.0 review: the reviewed session of a saved machine, with no copy here, said the CLI's "check the id".
        if (SystemInfo.isWindows) return
        val svc = com.cellobservatory.observatory.services.ObservatoryService.getInstance(project)
        svc.remotePin = com.cellobservatory.observatory.services.ObservatoryService.RemotePin("s-remote", "build-box")
        try {
            val where = "s-remote is on build-box: fetch a copy with oak sync to view its tracelet here, or read it there with oak tracelet --session s-remote."
            ReviewOps.showTracelet(project, null)
            until("the machine is named") { said.any { it == where } }
            // The Review toolbar and the Timeline's session list name the reviewed session by its id: the same answer.
            ReviewOps.showTracelet(project, "s-remote")
            until("the machine is named again") { said.count { it == where } == 2 }
            assertTrue("nothing is read here: ${calls()}", calls().none { it.startsWith("tracelet --session") })
            // Another session, named while this one is pinned, is read here as before.
            ReviewOps.showTracelet(project, "s-gone")
            until("another session is read here") { calls().any { it == "tracelet --session s-gone --json" } }
        } finally { svc.remotePin = null }
    }

    fun testItIsOfferedWhereASessionsFolderIs() {
        if (SystemInfo.isWindows) return
        val folder = Files.createDirectories(ClaudePaths.storeDir("s-view")).toFile()
        val row = SessionRow("s-view", "Fixture session", System.currentTimeMillis(), current = true, edits = 2, pending = 2, files = 2, storeBytes = 10, storePath = folder.path)
        // The Timeline chip's list: the reviewed session's tracelet, beside its folder; none for a session not listed here.
        fun labels(current: String): List<String> {
            val popup = TimelineSessionAction(project).sessionPopup(listOf(row), current, System.currentTimeMillis(), null)
            try {
                val list = UIUtil.findComponentOfType(popup.content, JList::class.java)!!
                return (0 until list.model.size).map { list.model.getElementAt(it).toString() }
            } finally { Disposer.dispose(popup) }
        }
        val listed = labels("s-view")
        assertEquals(listed.toString(), listed.indexOf(TimelineSessionAction.STORE_FOLDER) - 1, listed.indexOf(TimelineSessionAction.TRACELET))
        assertEquals("📂  Open this session's tracelet folder", TimelineSessionAction.STORE_FOLDER)
        assertEquals("🗄  Tracelets folder…", TimelineSessionAction.STORE)
        assertFalse(TimelineSessionAction.TRACELET in labels("s-elsewhere"))

        // The review toolbar: Show Tracelet beside Open Tracelet Folder, for the reviewed session.
        ObservatorySettings.instance.state.session = "s-view"
        com.cellobservatory.observatory.services.ObservatoryService.getInstance(project).refresh()
        val panel = EditsTreePanel(project, EditsTreePanel.Mode.DIFFS)
        fun all(g: ActionGroup): List<AnAction> = g.getChildren(null).flatMap { if (it is ActionGroup) listOf(it) + all(it) else listOf(it) }
        fun toolbars(c: Container): List<ActionToolbarImpl> = c.components.flatMap { (if (it is ActionToolbarImpl) listOf(it) else emptyList()) + (if (it is Container) toolbars(it) else emptyList()) }
        val actions = toolbars(panel).flatMap { all(it.actionGroup) }
        val texts = actions.map { it.templatePresentation.text }
        assertEquals(texts.toString(), texts.indexOfFirst { it?.startsWith("Open Tracelet Folder") == true } - 1, texts.indexOf("Show Tracelet"))
        actions.first { it.templatePresentation.text == "Show Tracelet" }
            .actionPerformed(AnActionEvent.createFromDataContext("TraceletViewTest", null, SimpleDataContext.getProjectContext(project)))
        until("the toolbar reads the reviewed session's tracelet") { calls().contains("tracelet --session s-view --json") }

        // The session choosers' and the Overview's right-click menus build their items in Swing popups the harness cannot
        // open: their route to the one entry point is pinned here.
        val ui = File("src/main/kotlin/com/cellobservatory/observatory/ui")
        assertTrue("control: the plugin sources are readable from the test's working directory", ui.isDirectory)
        assertTrue(File(ui, "ChangeMapPanel.kt").readText().contains("menuItem(ReviewOps.SHOW_TRACELET) { ReviewOps.showTracelet(project, row.id) }"))
        assertTrue(File(ui, "ReviewOps.kt").readText().contains("JMenuItem(SHOW_TRACELET).apply {\n                        addActionListener { showTracelet(project, target.first.id) }"))
    }

    fun testTheFolderAndItsMoveDriveTheTraceletVerb() {
        if (SystemInfo.isWindows) return
        val info = ObservatoryCli.store(null)
        assertEquals("/work/home/.claude/oak", info?.dir)
        assertNull(ObservatoryCli.storeMove(null, "/work/elsewhere").error)
        assertNull(ObservatoryCli.storeMove(null, null).error)
        assertEquals(listOf("tracelet --json", "tracelet --move /work/elsewhere", "tracelet --default"), calls().filter { it.startsWith("tracelet") || it.startsWith("store") })
        assertEquals(listOf("tracelet", "--session", "s-view", "--json"), ObservatoryCli.traceletArgs("s-view"))
        assertEquals(listOf("open", "--session", "s-view", "--json"), ObservatoryCli.openSessionTraceArgs("s-view"))
    }
}

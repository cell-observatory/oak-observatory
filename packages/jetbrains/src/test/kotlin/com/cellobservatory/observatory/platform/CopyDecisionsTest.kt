package com.cellobservatory.observatory.platform

import com.cellobservatory.observatory.core.ClaudePaths
import com.cellobservatory.observatory.services.ObservatoryService
import com.cellobservatory.observatory.settings.ObservatorySettings
import com.cellobservatory.observatory.ui.ReviewNavBar
import com.cellobservatory.observatory.ui.ReviewOps
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.actionSystem.ActionPlaces
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.actionSystem.Presentation
import com.intellij.openapi.actionSystem.impl.SimpleDataContext
import com.intellij.openapi.util.SystemInfo
import com.intellij.util.ui.UIUtil
import java.io.File
import java.nio.file.Files

/**
 * A copy oak sync fetched from another machine is decided there, so every decision action here shows itself disabled on
 * one, its description saying why, before the click rather than after it (ReviewOps.refuseOnCopy stays the backstop).
 * This machine's own session gets the same actions back, enabled and described as before, through the same presentation:
 * the platform carries a toolbar's presentation from one update into the next.
 */
class CopyDecisionsTest : ObservatoryPlatformTestCase() {
    private lateinit var dir: File
    private var oldBin: String? = null
    private var oldPin: String? = null
    private val copy = "fetched-copy-0002"
    private val own = "own-session-0003"
    private val reason = "A copy oak sync fetched from lab-b: read-only here — decide it on lab-b"

    override fun setUp() {
        super.setUp()
        dir = Files.createTempDirectory("oak-copy-decisions").toFile()
        ClaudePaths.configDirOverride = dir.toPath()
        oldBin = ObservatorySettings.instance.state.observatoryBin
        oldPin = ObservatorySettings.instance.state.session
        // A stub oak that only records its calls: an update() that ran the CLI would show in them.
        // Not `oak`: in the config dir, that is OAK's own folder since 0.13.0.
        ObservatorySettings.instance.state.observatoryBin = File(dir, "oak-stub").apply {
            writeText("#!/bin/sh\nprintf '%s\\n' \"${'$'}*\" >> '${dir.path}/calls'\nprintf '{}'\n")
            setExecutable(true)
        }.path
        // The copy: a store under sync/replicas, the label oak sync read for its machine, and the transcript it brings.
        val replica = ClaudePaths.rootDir().resolve("sync").resolve("replicas").resolve("abcdefabcdef").resolve(copy)
        Files.createDirectories(replica)
        Files.writeString(replica.resolve("log.jsonl"), """{"id":1,"ts":1,"tool":"Edit","file":"/work/project/a.txt","beforeBlob":null,"afterBlob":null,"status":"pending"}""" + "\n")
        Files.createDirectories(ClaudePaths.rootDir().resolve("sync").resolve("index"))
        Files.writeString(ClaudePaths.rootDir().resolve("sync").resolve("index").resolve("abcdefabcdef.json"), """{"label":"lab-b","savedAt":1,"inventory":{}}""")
        val transcripts = Files.createDirectories(dir.toPath().resolve("projects").resolve("-work-project"))
        Files.writeString(transcripts.resolve("$copy.jsonl"), "{}\n")
        // This machine's own session: a store of its own.
        Files.createDirectories(ClaudePaths.storeDir(own))
        Files.writeString(ClaudePaths.storeDir(own).resolve("log.jsonl"), """{"id":1,"ts":1,"tool":"Edit","file":"/work/project/b.txt","beforeBlob":null,"afterBlob":null,"status":"pending"}""" + "\n")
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

    private fun pin(session: String) {
        ObservatorySettings.instance.state.session = session
        ObservatoryService.getInstance(project).refresh()
        assertEquals(session, ObservatoryService.getInstance(project).currentSession())
    }

    private fun calls() = File(dir, "calls").takeIf { it.exists() }?.readLines().orEmpty()

    /** Update [action] into [presentation], as a toolbar does: the same presentation, update after update. */
    private fun update(action: AnAction, presentation: Presentation, file: com.intellij.openapi.vfs.VirtualFile? = null): Presentation {
        val ctx = SimpleDataContext.builder().add(CommonDataKeys.PROJECT, project).apply { if (file != null) add(CommonDataKeys.VIRTUAL_FILE, file) }.build()
        action.update(AnActionEvent.createFromDataContext(ActionPlaces.TOOLBAR, presentation, ctx))
        return presentation
    }

    fun testTheSharedCheckNamesTheMachineOnACopyOnly() {
        pin(copy)
        assertEquals(reason, ReviewOps.copyReason(project))
        assertEquals("a diff or stacked tab on the copy, from any view", reason, ReviewOps.copyReason(project, copy))
        assertNull("this machine's own session, though a copy is in view", ReviewOps.copyReason(project, own))
        pin(own)
        assertNull(ReviewOps.copyReason(project))
        assertNull(ReviewOps.copyReason(project, own))
        assertEquals("a tab still open on the copy after the view moved on", reason, ReviewOps.copyReason(project, copy))
        assertNull("no project, no copy", ReviewOps.copyReason(null))
    }

    fun testDecisionActionsAreDisabledOnACopyAndSayWhyThenComeBackOnOwnSession() {
        val am = ActionManager.getInstance()
        val acceptAll = am.getAction("ClaudeObservatory.AcceptAll")
        val keepFile = am.getAction("ClaudeObservatory.KeepOpenFile")
        val keep = ReviewNavBar(project).keepAction()
        val file = myFixture.configureByText("a.txt", "after\n").virtualFile
        val presentations = listOf(acceptAll, keepFile, keep).associateWith { it.templatePresentation.clone() }

        pin(copy)
        for ((action, p) in presentations) {
            update(action, p, file)
            assertFalse("${p.text} is enabled on a copy", p.isEnabled)
            assertEquals("${p.text} says why", reason, p.description)
        }

        pin(own)
        update(acceptAll, presentations.getValue(acceptAll), file).let {
            assertTrue("Accept All is back on this machine's own session", it.isEnabled)
            assertEquals("Accept every pending agent edit in this session", it.description)
        }
        update(keepFile, presentations.getValue(keepFile), file).let {
            assertTrue("Keep All Edits in File is back", it.isEnabled)
            assertEquals("Keep every pending agent edit in the active file", it.description)
        }
        update(keep, presentations.getValue(keep), file).let {
            assertTrue("the nav bar's Keep is back", it.isEnabled)
            assertEquals("Keep This Edit", it.description)
        }
        // …and its own rule still applies: no file in context, no Keep All Edits in File.
        assertFalse(update(keepFile, presentations.getValue(keepFile)).isEnabled)
    }

    fun testActionsThatDoNotDecideStayEnabledOnACopy() {
        pin(copy)
        val export = ActionManager.getInstance().getAction("ClaudeObservatory.ExportTrace")
        val p = update(export, export.templatePresentation.clone())
        assertTrue("exporting a copy's trace reads it, and stays offered", p.isEnabled)
        val chat = ReviewNavBar(project).chatEditAction()
        val c = update(chat, chat.templatePresentation.clone())
        assertTrue(c.isEnabled)
        assertEquals("Chat about this edit — copies its context, opens your agent · copy from lab-b · read-only", c.description)
    }

    /** update() runs on every toolbar tick: the check reads the service's memo, never the CLI. */
    fun testTheCheckRunsNoCliAndStaysCheap() {
        if (SystemInfo.isWindows) return // the stub oak is a POSIX script
        pin(copy)
        // Let anything the pin started settle, so a call recorded below can only come from the updates.
        var seen = -1
        val settle = System.currentTimeMillis() + 10_000
        while (seen != calls().size && System.currentTimeMillis() < settle) { seen = calls().size; UIUtil.dispatchAllInvocationEvents(); Thread.sleep(500) }
        val before = calls()
        val acceptAll = ActionManager.getInstance().getAction("ClaudeObservatory.AcceptAll")
        val keep = ReviewNavBar(project).keepAction()
        val p = acceptAll.templatePresentation.clone()
        val q = keep.templatePresentation.clone()
        val started = System.nanoTime()
        repeat(5_000) { update(acceptAll, p); update(keep, q) }
        val ms = (System.nanoTime() - started) / 1_000_000
        assertEquals("no CLI run from update()", before, calls())
        assertFalse(p.isEnabled)
        assertTrue("10,000 updates took ${ms} ms", ms < 5_000)
        println("CopyDecisionsTest: 10,000 decision updates on a copy took $ms ms")
        // Control: the stub does record a CLI run, so the silence above is the updates', not the instrument's.
        com.intellij.openapi.application.ApplicationManager.getApplication().executeOnPooledThread<Unit> {
            com.cellobservatory.observatory.core.ObservatoryCli.run(listOf("probe-after-updates"), null)
        }.get(30, java.util.concurrent.TimeUnit.SECONDS)
        assertTrue(calls().toString(), calls().contains("probe-after-updates"))
    }
}

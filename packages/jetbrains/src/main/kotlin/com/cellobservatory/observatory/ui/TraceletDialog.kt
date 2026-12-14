package com.cellobservatory.observatory.ui

import com.cellobservatory.observatory.core.ObservatoryCli
import com.cellobservatory.observatory.model.TraceletParser
import com.cellobservatory.observatory.model.TraceletView
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.ui.components.JBScrollPane
import com.intellij.ui.components.JBTabbedPane
import com.intellij.ui.components.JBTextArea
import com.intellij.util.concurrency.AppExecutorUtil
import com.intellij.util.ui.JBUI
import java.awt.BorderLayout
import java.awt.Font
import java.awt.event.ActionEvent
import java.util.concurrent.atomic.AtomicBoolean
import javax.swing.Action
import javax.swing.JComponent
import javax.swing.JPanel
import javax.swing.text.DefaultCaret

/**
 * Show Tracelet: one session's tracelet, as `oak tracelet --session <id> --json` reads it, in five tabs (Activity, Edits,
 * Logs, File versions, Sync), each holding the newest entries, oldest first, and saying how many older ones it left out.
 * Read-only and plain text throughout, as the trace file viewer is. Non-modal; while it is open it reads the tracelet again
 * every [REFRESH_MS], off the EDT and one read at a time. Its buttons open the session's trace, export it, and open the
 * tracelet's folder.
 */
class TraceletDialog(private val project: Project, first: TraceletView) : DialogWrapper(project, false, DialogWrapper.IdeModalityType.MODELESS) {
    @Volatile internal var view: TraceletView = first
        private set
    private var readAt = System.currentTimeMillis()
    private var failure: String? = null
    internal val header = area()
    internal val bodies = List(TraceletParser.TITLES.size) { area(mono = true) }
    internal val tabs = JBTabbedPane()
    private val reading = AtomicBoolean(false)
    internal val timer = javax.swing.Timer(REFRESH_MS) { refresh() }

    internal val traceAction: Action = object : DialogWrapperAction("Open Trace") {
        override fun doAction(e: ActionEvent?) = ReviewOps.openSessionTrace(project, view.session)
    }
    internal val exportAction: Action = object : DialogWrapperAction("Export Trace…") {
        override fun doAction(e: ActionEvent?) = ReviewOps.exportTrace(project, view.session, null)
    }
    internal val folderAction: Action = object : DialogWrapperAction("Open Folder") {
        override fun doAction(e: ActionEvent?) = ReviewOps.revealStoreFolder(project, view.dir)
    }

    init {
        setTitle("Tracelet: session ${first.session.take(8)}" + (first.copyFrom?.let { " · copy from $it" } ?: ""))
        setCancelButtonText("Close")
        init()
        render()
        timer.start()
    }

    private fun area(mono: Boolean = false) = JBTextArea().apply {
        isEditable = false
        lineWrap = true
        wrapStyleWord = true
        if (mono) font = Font(Font.MONOSPACED, Font.PLAIN, font.size)
        // A read every few seconds replaces the text: the reader's place stays where it is.
        (caret as? DefaultCaret)?.updatePolicy = DefaultCaret.NEVER_UPDATE
    }

    override fun createCenterPanel(): JComponent {
        bodies.forEachIndexed { i, body -> tabs.addTab(TraceletParser.TITLES[i], JBScrollPane(body)) }
        return JPanel(BorderLayout(0, JBUI.scale(8))).apply {
            add(header, BorderLayout.NORTH)
            add(tabs, BorderLayout.CENTER)
            preferredSize = JBUI.size(900, 600)
        }
    }

    override fun createActions(): Array<Action> = arrayOf(traceAction, exportAction, folderAction, cancelAction)

    private fun render() {
        header.text = TraceletParser.headerText(view, readAt, failure, REFRESH_MS / 1000)
        view.sections.forEachIndexed { i, s ->
            tabs.setTitleAt(i, TraceletParser.tabTitle(s))
            val text = TraceletParser.sectionText(s)
            if (bodies[i].text != text) bodies[i].text = text
        }
        folderAction.isEnabled = view.dir != null
    }

    /** One read of the tracelet, off the EDT; none while one is still running. A failed read keeps what was read before,
     *  and says why. */
    internal fun refresh() {
        if (!reading.compareAndSet(false, true)) return
        val session = view.session
        AppExecutorUtil.getAppExecutorService().submit {
            val r = runCatching { ObservatoryCli.run(ObservatoryCli.traceletArgs(session), project.basePath) }.getOrNull()
            val next = r?.takeIf { it.ok }?.let { TraceletParser.parse(it.stdout) }
            val why = if (next != null) null
                else if (r == null || !r.ok) ObservatoryCli.failureMessage(r?.stdout.orEmpty(), r?.stderr.orEmpty(), "the oak CLI did not answer").removePrefix("oak: ")
                else "the oak CLI gave no tracelet"
            ApplicationManager.getApplication().invokeLater({
                reading.set(false)
                if (isDisposed || project.isDisposed) return@invokeLater
                if (next != null) {
                    view = next
                    readAt = System.currentTimeMillis()
                }
                failure = why
                render()
            }, ModalityState.any())
        }
    }

    override fun dispose() {
        timer.stop()
        super.dispose()
    }

    companion object {
        /** How often an open tracelet view reads its tracelet again. */
        const val REFRESH_MS = 3_000
    }
}

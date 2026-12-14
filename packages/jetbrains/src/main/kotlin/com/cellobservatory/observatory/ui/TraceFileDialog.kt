package com.cellobservatory.observatory.ui

import com.cellobservatory.observatory.model.TraceFileView
import com.cellobservatory.observatory.model.TraceParser
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.ui.OnePixelSplitter
import com.intellij.ui.components.JBList
import com.intellij.ui.components.JBScrollPane
import com.intellij.ui.components.JBTabbedPane
import com.intellij.ui.components.JBTextArea
import com.intellij.util.ui.JBUI
import java.awt.BorderLayout
import java.awt.Font
import javax.swing.Action
import javax.swing.DefaultListCellRenderer
import javax.swing.JComponent
import javax.swing.JPanel
import javax.swing.ListSelectionModel

/** A list renderer that shows a row as the text it is: a Swing label renders any string starting with `<html>` as HTML,
 *  and a trace file's paths are the sender's to choose. */
internal fun plainTextRenderer(): DefaultListCellRenderer = object : DefaultListCellRenderer() {
    init { putClientProperty("html.disable", true) }
}

/**
 * A trace file someone exported, as `oak open --json` reads it, or a session's trace built from its tracelet here
 * (`oak open --session <id> --json`): a header, the files with their edits, an edit's diff on
 * selection, and the prompts and actions as lists. Read-only and plain text throughout — text areas, and a list whose
 * renderer has HTML switched off, since a Swing label renders any string that starts with `<html>`. Nothing in the
 * file is opened, followed or run, and the dialog offers no decision on it. Non-modal, so it stays open beside the code.
 */
class TraceFileDialog(project: Project, private val view: TraceFileView) : DialogWrapper(project, false, DialogWrapper.IdeModalityType.MODELESS) {
    init {
        setTitle(if (view.fromTracelet) "Trace: " + view.title.ifBlank { "session " + view.session.take(8) } else "Trace file: " + java.io.File(view.path).name)
        setCancelButtonText("Close")
        init()
    }

    private fun text(body: String, mono: Boolean = false) = JBTextArea(body).apply {
        isEditable = false
        lineWrap = !mono
        wrapStyleWord = !mono
        if (mono) font = Font(Font.MONOSPACED, Font.PLAIN, font.size)
        caretPosition = 0
    }

    override fun createCenterPanel(): JComponent {
        val rows = TraceParser.fileRows(view)
        val diffs = view.edits.associate { it.n to it.diff }
        val diff = text("Select an edit to see its diff.", mono = true)
        val list = JBList(rows.map { it.first }).apply {
            selectionMode = ListSelectionModel.SINGLE_SELECTION
            cellRenderer = plainTextRenderer()
            addListSelectionListener { e ->
                if (e.valueIsAdjusting) return@addListSelectionListener
                val n = rows.getOrNull(selectedIndex)?.second ?: return@addListSelectionListener
                diff.text = diffs[n].orEmpty().ifEmpty { "(this edit has no diff in the file)" }
                diff.caretPosition = 0
            }
        }
        val files = OnePixelSplitter(false, 0.4f).apply {
            firstComponent = JBScrollPane(list)
            secondComponent = JBScrollPane(diff)
        }
        fun numbered(items: List<String>?, none: String) =
            items?.takeIf { it.isNotEmpty() }?.mapIndexed { i, t -> "${i + 1}. $t" }?.joinToString("\n\n") ?: none
        val tabs = JBTabbedPane().apply {
            addTab("Files (${view.files.size})", files)
            addTab("Prompts (${view.prompts?.size ?: 0})", JBScrollPane(text(numbered(view.prompts, "The file holds no prompts."))))
            addTab("Actions (${view.actions?.size ?: 0})", JBScrollPane(text(numbered(view.actions, "The file holds no actions."), mono = true)))
        }
        return JPanel(BorderLayout(0, JBUI.scale(8))).apply {
            add(JBScrollPane(text(TraceParser.headerText(view))).apply { preferredSize = JBUI.size(860, 190) }, BorderLayout.NORTH)
            add(tabs, BorderLayout.CENTER)
            preferredSize = JBUI.size(900, 640)
        }
    }

    override fun createActions(): Array<Action> = arrayOf(cancelAction)
}

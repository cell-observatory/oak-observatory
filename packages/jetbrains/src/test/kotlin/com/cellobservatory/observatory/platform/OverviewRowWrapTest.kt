package com.cellobservatory.observatory.platform

import com.cellobservatory.observatory.core.ClaudePaths
import com.cellobservatory.observatory.model.*
import com.cellobservatory.observatory.services.ObservatoryService
import com.cellobservatory.observatory.settings.ObservatorySettings
import com.cellobservatory.observatory.ui.ChangeMapPanel
import com.cellobservatory.observatory.ui.ColumnGroupPane
import com.cellobservatory.observatory.ui.WrappingColoredText
import com.intellij.ui.SimpleColoredComponent
import com.intellij.ui.SimpleTextAttributes
import java.awt.Component
import java.awt.Container
import java.awt.event.ComponentEvent
import java.nio.file.Files
import javax.swing.*
import javax.swing.tree.DefaultMutableTreeNode

/** Actual default splitters and actual renderers, measured without opening a window. */
class OverviewRowWrapTest : ObservatoryPlatformTestCase() {
    fun testWrappingPreservesStylesAndWholeCharactersInLongIdentifiers() {
        val bold = SimpleTextAttributes(SimpleTextAttributes.STYLE_BOLD, java.awt.Color.RED)
        val dim = SimpleTextAttributes.GRAYED_SMALL_ATTRIBUTES
        val source = SimpleColoredComponent().apply {
            font = java.awt.Font("Dialog", java.awt.Font.PLAIN, 13)
            append("Inspect cafe\u0301 👩‍💻 ", bold)
            append("unbrokenWidgetIdentifier".repeat(5) + " · all text retained", dim)
        }
        val wrapped = WrappingColoredText()
        for (width in listOf(75, 200, 600, 75)) {
            wrapped.configure(source, width)
            assertEquals(source.getCharSequence(false).toString(), text(wrapped))
            val expected = buildList<SimpleTextAttributes> {
                val fragments = source.iterator()
                while (fragments.hasNext()) { val s = fragments.next(); repeat(s.length) { add(fragments.textAttributes) } }
            }
            val actual = buildList<SimpleTextAttributes> {
                for (child in wrapped.components.filterIsInstance<SimpleColoredComponent>()) {
                    assertTrue("a line fits $width px", child.preferredSize.width <= width)
                    val line = child.getCharSequence(false).toString()
                    assertFalse("a combining mark must stay with its letter", line.startsWith("\u0301"))
                    assertFalse("a surrogate pair must stay whole", line.firstOrNull()?.isLowSurrogate() == true)
                    assertFalse("an emoji sequence must stay whole", line.startsWith("\u200d") || line.endsWith("\u200d"))
                    val fragments = child.iterator()
                    while (fragments.hasNext()) { val s = fragments.next(); repeat(s.length) { add(fragments.textAttributes) } }
                }
            }
            assertEquals("wrapping preserves each character's style", expected, actual)
            wrapped.size = wrapped.preferredSize
            layoutRenderer(wrapped)
            val image = java.awt.image.BufferedImage(wrapped.width, wrapped.height, java.awt.image.BufferedImage.TYPE_INT_ARGB)
            val graphics = image.createGraphics()
            try { wrapped.paint(graphics) } finally { graphics.dispose() }
        }
    }

    fun testDefaultColumnsWrapEveryRowAndRemeasureOnResize() {
        val settings = ObservatorySettings.instance
        val saved = settings.state
        val config = Files.createTempDirectory("oak-overview-wrap")
        ClaudePaths.configDirOverride = config
        settings.loadState(ObservatorySettings.State().apply { observatoryBin = "/bin/false" })
        val service = ObservatoryService.getInstance(project)
        val fetch = field(service, "workersFetch")!!
        val oldFetch = listOf("value", "fetchedKey", "fetchedAt").associateWith { field(fetch, it) }
        try {
            val workers = SessionsParser.parse("""{"sessions":[],"workers":[
              {"session":"working","key":"lab:working","title":"Check copper widgets","machine":"lab","kind":"codex","state":"working","phase":"working","tokens":4500,"sparkline":[0,1,4,2,0],"subagents":[
                {"agentId":"child","description":"Inspect nested widget layout","phase":"working","currentTask":"Verify every nested widget and its long descriptive label remains readable after resizing the grouped columns"}]},
              {"session":"blocked","key":"lab:blocked","title":"Review cobalt widgets","machine":"lab","kind":"codex","state":"blocked","phase":"awaiting-input","tokens":2200},
              {"session":"done","key":"lab:done","title":"Finished amber widgets","machine":"lab","kind":"claude","state":"done","phase":"done","tokens":1200}
            ]}""")!!
            set(fetch, "value", workers)
            set(fetch, "fetchedKey", "")
            set(fetch, "fetchedAt", System.currentTimeMillis() + 600_000)
            val panel = ChangeMapPanel(project)
            val tree = field(panel, "fleetTree") as JTree
            @Suppress("UNCHECKED_CAST")
            val sessions = field(panel, "sessionsList") as JList<Any>
            @Suppress("UNCHECKED_CAST")
            val processes = field(panel, "processesList") as JList<BackgroundProcess>
            @Suppress("UNCHECKED_CAST")
            val sessionsModel = field(panel, "sessionsModel") as DefaultListModel<Any>
            @Suppress("UNCHECKED_CAST")
            val processesModel = field(panel, "processesModel") as DefaultListModel<BackgroundProcess>
            // Keep the default geometry; reveal finished workers to measure their rows too.
            settings.state.overviewActiveOnly = false
            ChangeMapPanel::class.java.getDeclaredMethod("repaintNav", MultitaskResult::class.java)
                .apply { isAccessible = true }.invoke(panel, null)
            repeat(tree.rowCount + 2) { for (i in 0 until tree.rowCount) tree.expandRow(i) }
            sessionsModel.clear()
            for ((i, title) in listOf(
                "Review the complete copper widget rendering pipeline across every grouped navigation column",
                "Check " + "unbrokenWidgetIdentifier".repeat(7) + " and preserve its ending"
            ).withIndex()) sessionsModel.addElement(SessionRow(
                id = "session-$i", title = title, lastActiveMs = 0, current = false,
                edits = 12, pending = 3, files = 2, model = "Codex", tokens = 2400
            ))
            processesModel.clear()
            processesModel.addElement(BackgroundProcess(
                "shell-1", null, "npm test", "Check widget rendering and layout after every grouped navigation column resize",
                0, 0, true, "running", null, 1200, null, 1024, 0
            ))
            val failures = mutableListOf<String>()
            // Reuse the same tree/list when shrinking AND growing: stale cached heights also clip.
            for (width in listOf(900, 1200, 1600, 2000, 900)) {
                panel.setSize(width, 1000)
                repeat(6) { layout(panel) }
                val columns = SwingUtilities.getAncestorOfClass(ColumnGroupPane::class.java, tree) as ColumnGroupPane
                println("COLUMNS|$width|group=${columns.size}|stacked=${field(columns, "stacked")}")
                if (width >= 1200) {
                    val sw = viewport(sessions).width
                    val ww = viewport(tree).width
                    val pw = viewport(processes).width
                    if (ww < sw * 0.9 || ww < pw) failures += "Workers gets too little room: $sw/$ww/$pw"
                }
                for (i in 0 until sessions.model.size) {
                    val bounds = sessions.getCellBounds(i, i)
                    val c = sessions.cellRenderer.getListCellRendererComponent(sessions, sessions.model.getElementAt(i), i, false, false)
                    if (!text(c).contains((sessions.model.getElementAt(i) as SessionRow).displayName)) failures += "$width/Sessions/$i lost title text"
                    measure(width, "Sessions", i, c, bounds, viewport(sessions).extentSize.width, failures)
                    // The ○ and its title: a title too long for one line starts on the mark's line and wraps beside it.
                    val parts = (c as Container).components.filterIsInstance<JLabel>()
                    val mark = parts[0]
                    val first = parts[1]
                    if (first.y >= mark.y + mark.height) failures += "$width/Sessions/$i leaves its mark alone above the title"
                    var title = first.text
                    for (part in parts.drop(2)) {
                        if (title.length >= (sessions.model.getElementAt(i) as SessionRow).displayName.length) break
                        title += part.text
                        if (part.x + part.insets.left != first.x) failures += "$width/Sessions/$i wraps its title under the mark"
                    }
                }
                for (i in 0 until tree.rowCount) {
                    val node = tree.getPathForRow(i).lastPathComponent as DefaultMutableTreeNode
                    val bounds = tree.getRowBounds(i)
                    val c = tree.cellRenderer.getTreeCellRendererComponent(tree, node, false, tree.isExpanded(i), node.isLeaf, i, false)
                    if (i == 1 && !text(c).contains(workers.workers!![0].subagents[0].currentTask!!)) failures += "$width/Workers/$i lost task text"
                    if (i == 1 && Regex("\\bworking\\b").findAll(text(c)).count() != 1) failures += "$width/Workers/$i names its state other than once: ${text(c)}"
                    measure(width, "Workers", i, c, bounds, viewport(tree).extentSize.width, failures)
                    val selected = tree.cellRenderer.getTreeCellRendererComponent(tree, node, true, tree.isExpanded(i), node.isLeaf, i, true)
                    measure(width, "Workers-selected", i, selected, bounds, viewport(tree).extentSize.width, failures)
                }
                for (i in 0 until processes.model.size) {
                    val bounds = processes.getCellBounds(i, i)
                    val c = processes.cellRenderer.getListCellRendererComponent(processes, processes.model.getElementAt(i), i, false, false)
                    if (!text(c).contains(processes.model.getElementAt(i).description!!)) failures += "$width/Processes/$i lost description text"
                    measure(width, "Processes", i, c, bounds, viewport(processes).extentSize.width, failures)
                }
            }
            assertTrue(failures.joinToString("\n"), failures.isEmpty())

            // Refreshing a selected list must not remeasure all its rows after EACH insertion.
            // Bound renderer calls instead of wall time, and fail early if an O(n²) refill returns.
            processes.selectedIndex = 0
            val renderer = processes.cellRenderer
            var measurements = 0
            processes.cellRenderer = ListCellRenderer { list, value, index, selected, focus ->
                assertTrue("a 1,000-process refresh repeatedly measures earlier rows", ++measurements <= 3000)
                renderer.getListCellRendererComponent(list, value, index, selected, focus)
            }
            val many = List(1000) { processesModel[0].copy(id = "shell-$it") }
            try {
                ChangeMapPanel::class.java.getDeclaredMethod("repaintProcesses", ProcessesResult::class.java)
                    .apply { isAccessible = true }.invoke(panel, ProcessesResult("session-0", ProcessSummary(1000, 1000, 0), many))
                assertEquals(1000, processes.model.size)
                assertTrue("the renderer was actually measured", measurements > 0)
                println("PROCESS_REFRESH|rows=1000|measurements=$measurements")
            } finally {
                processes.cellRenderer = renderer
            }
        } finally {
            oldFetch.forEach { (name, value) -> set(fetch, name, value) }
            settings.loadState(saved)
            ClaudePaths.configDirOverride = null
            config.toFile().deleteRecursively()
        }
    }

    private fun measure(panelWidth: Int, column: String, row: Int, c: Component, bounds: java.awt.Rectangle?,
                        viewportWidth: Int, failures: MutableList<String>) {
        checkNotNull(bounds)
        val need = c.preferredSize
        val available = viewportWidth - bounds.x
        val label = "$panelWidth/$column/$row"
        println("GEOMETRY|$label|need=${need.width}x${need.height}|available=${available}x${bounds.height}|text=${text(c)}")
        if (need.width > available) failures += "$label needs ${need.width}px but gets ${available}px"
        if (need.height > bounds.height) failures += "$label needs ${need.height}px height but gets ${bounds.height}px"
        c.setSize(available, bounds.height)
        if (c is Container) layoutRenderer(c)
        fun checkChildren(parent: Container) {
            for (child in parent.components.filter { it.isVisible }) {
                if (child.x < 0 || child.x + child.width > parent.width || child.y + child.height > parent.height)
                    failures += "$label child ${child.javaClass.simpleName} exceeds row bounds: ${child.bounds} in ${parent.size}"
                if (child is SimpleColoredComponent && child.preferredSize.width > child.width)
                    failures += "$label coloured text is clipped inside its component"
                if (child is Container) checkChildren(child)
            }
        }
        if (c is Container) checkChildren(c)
        if (text(c).contains('…')) failures += "$label contains an ellipsis"
    }

    private fun text(c: Component): String = when (c) {
        is SimpleColoredComponent -> c.getCharSequence(false).toString()
        is JLabel -> c.text.orEmpty()
        is Container -> c.components.joinToString("") { text(it) }
        else -> ""
    }
    private fun viewport(c: Component) = SwingUtilities.getAncestorOfClass(JViewport::class.java, c) as JViewport
    private fun layout(c: Container) {
        c.doLayout()
        c.dispatchEvent(ComponentEvent(c, ComponentEvent.COMPONENT_RESIZED))
        for (child in c.components.filterIsInstance<Container>()) layout(child)
    }
    private fun layoutRenderer(c: Container) {
        c.doLayout()
        c.components.filterIsInstance<Container>().forEach { layoutRenderer(it) }
    }
    private fun field(v: Any, name: String) = v.javaClass.getDeclaredField(name).apply { isAccessible = true }.get(v)
    private fun set(v: Any, name: String, value: Any?) = v.javaClass.getDeclaredField(name).apply { isAccessible = true }.set(v, value)
}

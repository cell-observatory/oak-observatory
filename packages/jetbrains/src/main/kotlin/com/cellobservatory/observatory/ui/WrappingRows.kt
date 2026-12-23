package com.cellobservatory.observatory.ui

import com.intellij.ui.SimpleColoredComponent
import com.intellij.ui.components.JBList
import java.awt.Component
import java.awt.event.ComponentAdapter
import java.awt.event.ComponentEvent
import java.text.BreakIterator
import java.util.Locale
import javax.swing.BoxLayout
import javax.swing.DefaultListModel
import javax.swing.JComponent
import javax.swing.JPanel
import javax.swing.JViewport
import javax.swing.SwingUtilities

/** A row's width comes from its viewport, never from a previous, wider renderer measurement. */
internal fun rowViewportWidth(component: JComponent): Int =
    (SwingUtilities.getAncestorOfClass(JViewport::class.java, component) as? JViewport)
        ?.extentSize?.width?.takeIf { it > 0 } ?: component.width.takeIf { it > 0 } ?: 600

/** Variable-height lists need both a bounded width and fresh row heights after a divider moves. */
internal class WrappingList<T>(model: DefaultListModel<T>) : JBList<T>(model) {
    init {
        addComponentListener(object : ComponentAdapter() {
            override fun componentResized(e: ComponentEvent) {
                fixedCellHeight = 1
                fixedCellHeight = -1
                revalidate()
                repaint()
            }
        })
    }

    override fun getScrollableTracksViewportWidth() = true
}

/** Preserve every character, breaking at words when possible and at characters for long identifiers. */
internal fun wrapTextParts(text: String, width: Int, measure: (String) -> Int): List<String> {
    if (text.isEmpty() || measure(text) <= width) return listOf(text)
    val words = BreakIterator.getLineInstance(Locale.ROOT).apply { setText(text) }
    val parts = mutableListOf<String>()
    var line = ""
    var start = words.first()
    var end = words.next()
    while (end != BreakIterator.DONE) {
        val word = text.substring(start, end)
        if (line.isNotEmpty() && measure(line + word) > width) { parts += line; line = "" }
        if (measure(word) <= width) {
            line += word
        } else {
            val chars = BreakIterator.getCharacterInstance(Locale.ROOT).apply { setText(word) }
            var a = chars.first()
            var b = chars.next()
            while (b != BreakIterator.DONE) {
                val char = word.substring(a, b)
                if (line.isNotEmpty() && measure(line + char) > width) { parts += line; line = "" }
                line += char
                a = b; b = chars.next()
            }
        }
        start = end; end = words.next()
    }
    if (line.isNotEmpty()) parts += line
    return parts
}

/** Reflow the existing coloured fragments; the platform still paints their fonts, colours and icons. */
internal class WrappingColoredText : JPanel() {
    init { layout = BoxLayout(this, BoxLayout.Y_AXIS); isOpaque = false }

    fun configure(source: SimpleColoredComponent, width: Int) {
        removeAll()
        background = source.background
        isOpaque = source.isOpaque
        toolTipText = source.toolTipText
        // Keep the native renderer intact when it fits, including its focus/selection painting.
        if (source.preferredSize.width <= width) {
            source.alignmentX = Component.LEFT_ALIGNMENT
            source.maximumSize = source.preferredSize
            source.minimumSize = source.preferredSize
            add(source)
            return
        }
        fun line(first: Boolean) = SimpleColoredComponent().apply {
            font = source.font
            foreground = source.foreground
            background = source.background
            isOpaque = source.isOpaque
            ipad = source.ipad
            iconTextGap = source.iconTextGap
            if (first) icon = source.icon
            alignmentX = Component.LEFT_ALIGNMENT
            this@WrappingColoredText.add(this)
        }
        var current = line(true)
        val probe = SimpleColoredComponent().apply { font = source.font }
        val mainTextLength = source.getCharSequence(true).length
        val fragments = source.iterator()
        while (fragments.hasNext()) {
            val text = fragments.next()
            val attrs = fragments.textAttributes
            val mainText = fragments.offset < mainTextLength
            fun measure(s: String): Int {
                probe.clear()
                probe.append(s, attrs)
                return probe.preferredSize.width - probe.ipad.left - probe.ipad.right
            }
            // Split a long fragment before adding it; the first part may use the current line's tail.
            val words = BreakIterator.getLineInstance(Locale.ROOT).apply { setText(text) }
            var start = words.first()
            var end = words.next()
            while (end != BreakIterator.DONE) {
                val word = text.substring(start, end)
                if (current.getCharSequence(false).isNotEmpty() && current.preferredSize.width + measure(word) > width)
                    current = line(false)
                val room = (width - current.preferredSize.width).coerceAtLeast(1)
                val parts = wrapTextParts(word, room, ::measure)
                for ((i, part) in parts.withIndex()) {
                    if (i > 0) current = line(false)
                    current.append(part, attrs, mainText)
                }
                start = end; end = words.next()
            }
        }
        for (child in components) {
            child.maximumSize = child.preferredSize
            child.minimumSize = child.preferredSize
        }
    }
}

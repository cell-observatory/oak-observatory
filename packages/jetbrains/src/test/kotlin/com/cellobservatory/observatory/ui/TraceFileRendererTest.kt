package com.cellobservatory.observatory.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import javax.swing.JLabel
import javax.swing.JList
import javax.swing.plaf.basic.BasicHTML

/** A trace file's rows are someone else's text: the viewer's list shows `<html>…` as those characters, never as markup. */
class TraceFileRendererTest {
    @Test
    fun `a row that starts with html renders as plain text`() {
        val row = "<html><img src='http://example.invalid/x.png'><b>bold</b></html>"
        val label = plainTextRenderer().getListCellRendererComponent(JList(arrayOf(row)), row, 0, false, false) as JLabel
        assertEquals(row, label.text)
        assertNull("no HTML view was built for it", label.getClientProperty(BasicHTML.propertyKey))
    }

    @Test
    fun `control - a plain renderer would have rendered it`() {
        val row = "<html><b>bold</b></html>"
        val label = javax.swing.DefaultListCellRenderer().getListCellRendererComponent(JList(arrayOf(row)), row, 0, false, false) as JLabel
        assertNotNull("the stock renderer builds an HTML view, which is what the plain one must not", label.getClientProperty(BasicHTML.propertyKey))
    }
}

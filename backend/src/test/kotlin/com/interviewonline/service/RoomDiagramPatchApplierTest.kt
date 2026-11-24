package com.interviewonline.service

import com.fasterxml.jackson.databind.ObjectMapper
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.w3c.dom.Element

class RoomDiagramPatchApplierTest {
    private val mapper = ObjectMapper()
    private val applier = RoomDiagramPatchApplier(mapper, RoomDiagramValidator(mapper))

    @Test
    fun `native operations move descendants before deleting a group and disconnect its surviving edge`() {
        val result = apply(
            """
            {
              "cells": {
                "i": [{"id": "note", "parent": "1", "previous": "edge", "vertex": 1, "value": "Draft",
                       "geometry": "<mxGeometry x='40' y='20' width='100' height='20' as='geometry'/>"}],
                "u": {
                  "socket": {"previous": "", "geometry": "<mxGeometry x='300' width='60' height='40' as='geometry'/>"},
                  "worker": {"parent": "socket", "previous": ""},
                  "edge": {"style": null}
                },
                "r": ["group"]
              }
            }
            """
        )

        val cells = cells(result)
        assertTrue(result.cellsChanged)
        assertEquals(listOf("0", "1", "socket", "worker", "edge", "note"), cells.map { it.getAttribute("id") })
        assertEquals("socket", cells[3].getAttribute("parent"))
        assertFalse(cells[4].hasAttribute("source"))
        assertEquals("socket", cells[4].getAttribute("target"))
        assertFalse(cells[4].hasAttribute("style"))
        assertEquals("300", cells[2].getElementsByTagName("mxGeometry").item(0).attributes.getNamedItem("x").nodeValue)
        assertEquals("Draft", cells[5].getAttribute("value"))
    }

    @Test
    fun `anchor claims preserve a native inserted block and existing siblings`() {
        val source = document("""
            <mxCell id="a" parent="1" vertex="1"/>
            <mxCell id="b" parent="1" vertex="1"/>
            <mxCell id="c" parent="1" vertex="1"/>
        """)
        val result = apply(
            """
            {"cells":{
                "i":[{"id":"new","parent":"1","previous":"a","vertex":1},
                     {"id":"child","parent":"new","vertex":1}],
                "u":{"c":{"previous":"new"}}
            }}
            """,
            source
        )
        assertEquals(listOf("0", "1", "a", "new", "child", "c", "b"), cells(result).map { it.getAttribute("id") })
    }

    @Test
    fun `a draw io label can become a user object and return to a plain nullable label`() {
        val wrapped = apply(
            """
            {"cells":{"u":{"socket":{
              "xmlValue":"<UserObject label='Queue' role='producer'/>",
              "visible":0, "collapsed":1, "connectable":0
            }}}}
            """
        )
        val objectCell = cells(wrapped).single { it.getAttribute("id") == "socket" }
        assertEquals("UserObject", objectCell.tagName)
        assertEquals("Queue", objectCell.getAttribute("label"))
        assertEquals("producer", objectCell.getAttribute("role"))
        val inner = objectCell.getElementsByTagName("mxCell").item(0) as Element
        assertFalse(inner.hasAttribute("id"))
        assertFalse(inner.hasAttribute("value"))
        assertEquals("0", inner.getAttribute("visible"))
        assertEquals("1", inner.getAttribute("collapsed"))
        assertEquals("0", inner.getAttribute("connectable"))

        val bare = apply(
            """{"cells":{"u":{"socket":{"value":null,"visible":1,"collapsed":0,"connectable":1}}}}""",
            wrapped.xml,
        )
        val cell = cells(bare).single { it.getAttribute("id") == "socket" }
        assertEquals("mxCell", cell.tagName)
        for (attribute in listOf("visible", "collapsed", "connectable", "value")) assertFalse(cell.hasAttribute(attribute))
    }

    @Test
    fun `page metadata is restored without recording a cell change`() {
        val result = apply(
            """
            {"name":"System design","group":"Workshop","alt":"Description",
              "view":{"background":"\"#01344D\"","pageFormat":"{\"width\":800,\"height\":600}","shadowVisible":"true"}}
            """
        )
        assertFalse(result.cellsChanged)
        val page = result.document.getElementsByTagName("diagram").item(0) as Element
        assertEquals("System design", page.getAttribute("name"))
        assertEquals("Workshop", page.getAttribute("group"))
        assertEquals("Description", page.getAttribute("alt"))
        val graph = result.document.getElementsByTagName("mxGraphModel").item(0) as Element
        assertEquals("#01344D", graph.getAttribute("background"))
        assertEquals("800", graph.getAttribute("pageWidth"))
        assertEquals("600", graph.getAttribute("pageHeight"))
        assertEquals("1", graph.getAttribute("shadow"))
    }

    @Test
    fun `an update to a concurrently removed cell and an idempotent cell value change are no ops`() {
        val result = apply("""{"cells":{"u":{"removed":{"value":"Late change"},"socket":{"value":"Socket"}}}}""")
        assertFalse(result.cellsChanged)
        assertEquals(source, result.xml)
    }

    @Test
    fun `a stale terminal on a disconnected edge leaves the durable document intact`() {
        val baseline = source.replace(" source=\"group\"", "")
        val result = apply("""{"cells":{"u":{"edge":{"source":"removed"}}}}""", baseline)
        assertFalse(result.cellsChanged)
        assertEquals(baseline, result.xml)
    }

    @Test
    fun `a cyclic parent move and removal of the only diagram layer are rejected`() {
        for (patch in listOf(
            """{"cells":{"u":{"group":{"parent":"worker","previous":""}}}}""",
            """{"cells":{"r":["1"]}}""",
        )) {
            assertEquals("DIAGRAM_INVALID_DOCUMENT", assertThrows<ApiException> { apply(patch) }.code)
        }
    }

    @Test
    fun `a patch cannot create a duplicate id or register extra external resources`() {
        for (patch in listOf(
            """{"cells":{"i":[{"id":"socket","parent":"1","vertex":1}]}}""",
            """{"cells":{"u":{"socket":{"xmlValue":"<UserObject><attributes><mxCell/></attributes></UserObject>"}}}}""",
            """{"cells":{"u":{"socket":{"value":"Before\u0000after"}}}}""",
            """{"view":{"extFonts":"[{\"name\":\"External\",\"url\":\"https://example.invalid/font\"}]"}}""",
        )) {
            assertEquals("DIAGRAM_INVALID_DOCUMENT", assertThrows<ApiException> { apply(patch) }.code)
        }
    }

    private fun apply(page: String, baseline: String = source) =
        applier.apply(baseline, mapper.readTree("""{"u":{"room-diagram":$page}}"""))

    private fun cells(result: RoomDiagramPatchApplier.Result): List<Element> {
        val root = result.document.getElementsByTagName("root").item(0)
        return (0 until root.childNodes.length).mapNotNull { root.childNodes.item(it) as? Element }
    }

    private fun document(cells: String) = """
        <mxfile><diagram id="room-diagram" name="Architecture"><mxGraphModel><root>
            <mxCell id="0"/><mxCell id="1" parent="0"/>
            $cells
        </root></mxGraphModel></diagram></mxfile>
    """.trimIndent()

    private val source = document("""
        <mxCell id="group" parent="1" vertex="1" style="group"/>
        <mxCell id="worker" parent="group" vertex="1"><mxGeometry x="2" as="geometry"/></mxCell>
        <mxCell id="socket" parent="1" vertex="1" value="Socket"><mxGeometry x="200" as="geometry"/></mxCell>
        <mxCell id="edge" parent="1" edge="1" source="group" target="socket" style="edgeStyle=orthogonalEdgeStyle;">
            <mxGeometry relative="1" as="geometry"/>
        </mxCell>
    """)
}

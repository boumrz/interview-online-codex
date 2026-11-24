package com.interviewonline.service

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.http.HttpStatus
import org.springframework.stereotype.Component
import org.w3c.dom.Document
import org.w3c.dom.Element
import org.w3c.dom.Node
import java.io.StringWriter
import javax.xml.XMLConstants
import javax.xml.transform.OutputKeys
import javax.xml.transform.TransformerFactory
import javax.xml.transform.dom.DOMSource
import javax.xml.transform.stream.StreamResult

/** Applies the pinned draw.io single-page diff to the authoritative graph. */
@Component
class RoomDiagramPatchApplier(
    private val mapper: ObjectMapper,
    private val validator: RoomDiagramValidator,
) {
    data class Result(val xml: String, val cellsChanged: Boolean, val document: Document)

    fun apply(xml: String, patch: JsonNode): Result {
        val document = validator.parsePatchBaseline(xml)
        val page = document.documentElement.directChild("diagram") ?: invalid()
        val model = page.directChild("mxGraphModel") ?: invalid()
        val pagePatch = patch.path("u").path(page.getAttribute("id"))
        val cellPatch = pagePatch.path("cells")
        val cellsChanged = if (!cellPatch.isMissingNode) applyCells(model.directChild("root") ?: invalid(), cellPatch) else false
        val viewChanged = applyPageProperties(page, model, pagePatch)
        return Result(if (cellsChanged || viewChanged) serialize(document) else xml, cellsChanged, document)
    }

    private class Cell(val id: String, var entry: Element, val node: Element) {
        val parent: String get() = node.getAttribute("parent")
    }

    private class ParentOrder {
        private val claims = linkedMapOf<String, MutableList<String>>()

        fun claim(after: String, id: String) {
            claims.getOrPut(after, ::mutableListOf).add(id)
        }

        fun emit(): List<String> {
            val order = mutableListOf<String>()
            val pending = ArrayDeque<String>()
            val seen = hashSetOf<String>()
            fun emitFrom(anchor: String) {
                claims.remove(anchor)?.asReversed()?.forEach(pending::addLast)
                while (pending.isNotEmpty()) {
                    val id = pending.removeLast()
                    if (!seen.add(id)) continue
                    order.add(id)
                    claims.remove(id)?.asReversed()?.forEach(pending::addLast)
                }
            }

            // draw.io walks predecessor chains depth-first, then appends chains
            // whose anchor disappeared while a concurrent edit was being rebased.
            emitFrom("")
            claims.keys.sorted().forEach(::emitFrom)
            return order
        }
    }

    private fun applyCells(root: Element, patch: JsonNode): Boolean {
        val cells = linkedMapOf<String, Cell>()
        root.childElements().forEach { entry ->
            val node = if (entry.tagName == "mxCell") entry else entry.directChild("mxCell") ?: invalid()
            val id = entry.getAttribute("id")
            if (id.isEmpty() || cells.put(id, Cell(id, entry, node)) != null) invalid()
        }
        val graphRoot = cells.values.singleOrNull { it.parent.isEmpty() } ?: invalid()
        val inserted = patch.path("i")
        val updates = patch.path("u")
        val removes = patch.path("r").mapTo(hashSetOf()) { it.asText() }
        if (graphRoot.id in removes) invalid()
        val structural = !inserted.isEmpty || removes.isNotEmpty() || updates.any { it.has("previous") || it.has("parent") }
        val originalChildren = if (structural) {
            cells.values.filter { it.parent.isNotEmpty() }.groupBy({ it.parent }, { it.id })
        } else emptyMap()

        var changed = false
        val orders = mutableMapOf<String, ParentOrder>()
        val placed = hashSetOf<String>()
        val terminalUpdates = hashSetOf<String>()

        for (insert in inserted) {
            val id = insert.path("id").asText()
            val parent = insert.path("parent").asText()
            if (id.isEmpty() || parent.isEmpty() || id in cells) invalid()
            val node = root.ownerDocument.createElement("mxCell")
            node.setAttributeValue("id", id)
            node.setAttributeValue("parent", parent)
            val cell = Cell(id, node, node)
            cells[id] = cell
            placed.add(id)
            orders.getOrPut(parent, ::ParentOrder).claim(insert.path("previous").asText(), id)
            updateContents(cell, insert, inserting = true)
            terminalUpdates.add(id)
            changed = true
        }

        // Explicit transfers follow inserts at the same anchor and use
        // lexicographic IDs, matching the ordering of the native editor.
        for (id in updates.fieldNames().asSequence().sorted()) {
            val update = updates.path(id)
            val cell = cells[id] ?: continue
            if (update.has("id") && update.path("id").asText() != id) invalid()
            val parent = update.get("parent")?.asText() ?: cell.parent
            if (parent != cell.parent && (!update.has("previous") || parent.isEmpty())) invalid()
            if (parent.isNotEmpty() && update.has("previous")) {
                if (!placed.add(id)) invalid()
                orders.getOrPut(parent, ::ParentOrder).claim(update.path("previous").asText(), id)
                changed = cell.node.setAttributeValue("parent", parent) || changed
            }
            changed = updateContents(cell, update, inserting = false, knownCells = cells) || changed
        }

        if (!structural) {
            // Geometry, styling and ordinary label edits retain the existing
            // flat element order. Only XML wrapper transitions move nodes.
            if (changed && cells.values.any { it.entry.parentNode !== root }) replaceEntries(root, cells.values)
            return changed
        }
        if (placed.isEmpty() && removes.isEmpty() && !changed) return false

        val orderedChildren = originalChildren.mapValuesTo(mutableMapOf()) { (_, children) ->
            children.filterNot { it in placed }
        }
        for ((parent, order) in orders) {
            if (parent !in cells) invalid()
            var previous = ""
            for (id in originalChildren[parent].orEmpty()) {
                if (id !in placed) order.claim(previous, id)
                previous = id
            }
            orderedChildren[parent] = order.emit()
        }

        val preorder = mutableListOf<Cell>()
        val visited = hashSetOf<String>()
        val removed = hashSetOf<String>()
        val pending = ArrayDeque<Pair<String, Int>>()
        pending.addLast(graphRoot.id to 0)
        while (pending.isNotEmpty()) {
            val (id, depth) = pending.removeLast()
            if (depth > MAX_GRAPH_DEPTH || !visited.add(id)) invalid()
            val cell = cells[id] ?: invalid()
            if (id in removes || cell.parent in removed) removed.add(id) else preorder.add(cell)
            orderedChildren[id].orEmpty().asReversed().forEach { child ->
                if (cells[child]?.parent != id) invalid()
                pending.addLast(child to depth + 1)
            }
        }
        // The flat XML may encode arbitrary references. Make sure every cell
        // remains reachable from one root and at least one layer is present.
        if (visited.size != cells.size || orderedChildren[graphRoot.id].orEmpty().none { it !in removed }) invalid()
        val survivingChildren = orderedChildren.mapValues { (_, ids) -> ids.filterNot { it in removed } }
        changed = changed || removed.isNotEmpty() || (placed.isNotEmpty() && survivingChildren != originalChildren)
        if (!changed) return false

        // A stale terminal reference has the same effect as a disconnect in
        // mxGraph. Preserve the edge geometry, including any terminal points.
        for (cell in preorder) {
            if (removed.isNotEmpty() || cell.id in terminalUpdates) clearMissingTerminals(cell, cells, removed)
        }
        replaceEntries(root, preorder)
        return true
    }

    private fun clearMissingTerminals(cell: Cell, cells: Map<String, Cell>, removed: Set<String>) {
        for (terminal in TERMINALS) {
            val target = cell.node.getAttribute(terminal)
            if (target.isNotEmpty() && (target in removed || target !in cells)) cell.node.removeAttribute(terminal)
        }
    }

    private fun replaceEntries(root: Element, cells: Collection<Cell>) {
        while (root.firstChild != null) root.removeChild(root.firstChild)
        cells.forEach { root.appendChild(it.entry) }
    }

    private fun updateContents(
        cell: Cell,
        update: JsonNode,
        inserting: Boolean,
        knownCells: Map<String, Cell>? = null,
    ): Boolean {
        val node = cell.node
        var changed = false
        val value = update.get("value")
        val xmlValue = update.get("xmlValue")
        // Native inserts prefer xmlValue, and updates prefer value when both
        // keys are present. Native diffs ordinarily contain just one key.
        if (xmlValue != null && (inserting || value == null)) {
            val wrapper = validator.parsePatchFragment(xmlValue.asText(), 500, 16).documentElement
            if (wrapper.tagName !in USER_OBJECTS || wrapper.getElementsByTagName("mxCell").length != 0) invalid()
            val attached = node.ownerDocument.importNode(wrapper, true) as Element
            attached.setAttributeValue("id", cell.id)
            val currentValue = if (cell.entry === node) null else (cell.entry.cloneNode(true) as Element).apply {
                removeChild(directChild("mxCell") ?: invalid())
            }
            if (currentValue == null || !currentValue.isEqualNode(attached)) {
                node.removeAttribute("id")
                node.removeAttribute("value")
                attached.appendChild(node)
                cell.entry = attached
                changed = true
            }
        } else if (value != null) {
            if (cell.entry !== node) {
                cell.entry = node
                node.setAttributeValue("id", cell.id)
                changed = true
            }
            changed = node.setAttributeValue("value", value.takeUnless(JsonNode::isNull)?.asText()) || changed
        }
        for (key in listOf("style", "source", "target")) {
            val entry = update.get(key) ?: continue
            val text = entry.takeUnless(JsonNode::isNull)?.asText()
            val normalized = if (key == "style") text else {
                if (text == cell.id) invalid()
                text?.takeIf { it.isNotEmpty() && (knownCells == null || it in knownCells) }
            }
            changed = node.setAttributeValue(key, normalized) || changed
        }
        for ((key, default) in FLAG_DEFAULTS) {
            val entry = update.get(key) ?: continue
            val valueText = entry.asInt().takeUnless { it == default }?.toString()
            changed = node.setAttributeValue(key, valueText) || changed
        }
        update.get("geometry")?.let {
            val parsed = validator.parsePatchFragment(it.asText(), 2_000, 16).documentElement
            if (parsed.tagName != "mxGeometry") invalid()
            parsed.setAttribute("as", "geometry")
            val before = node.directChild("mxGeometry")
            if (before == null || !before.isEqualNode(parsed)) {
                val imported = node.ownerDocument.importNode(parsed, true)
                if (before == null) node.appendChild(imported) else node.replaceChild(imported, before)
                changed = true
            }
        }
        return changed
    }

    private fun applyPageProperties(page: Element, model: Element, patch: JsonNode): Boolean {
        var changed = false
        for (attribute in listOf("name", "viewBox", "group", "alt")) {
            val value = patch.get(attribute)?.asText() ?: continue
            changed = page.setAttributeValue(attribute, if (attribute == "name") value else value.ifEmpty { null }) || changed
        }
        for ((property, rawValue) in patch.path("view").fields().asSequence()) {
            val value = if (rawValue.isNull) rawValue else mapper.readTree(rawValue.asText())
            val updated = when (property) {
                "foldingEnabled", "shadowVisible", "mathEnabled" -> {
                    if (!value.isBoolean) invalid()
                    val attribute = when (property) {
                        "foldingEnabled" -> "fold"
                        "shadowVisible" -> "shadow"
                        else -> "math"
                    }
                    model.setAttributeValue(attribute, if (value.asBoolean()) "1" else "0")
                }
                "pageScale", "measureScale" -> {
                    if (!value.isNumber || !value.asDouble().isFinite() || value.asDouble() <= 0) invalid()
                    model.setAttributeValue(property, value.asText().takeUnless { property == "measureScale" && value.asDouble() == 1.0 })
                }
                "pageFormat" -> {
                    val width = value.path("width")
                    val height = value.path("height")
                    if (!width.isNumber || !height.isNumber || !width.asDouble().isFinite() || !height.asDouble().isFinite() ||
                        width.asDouble() <= 0 || height.asDouble() <= 0
                    ) invalid()
                    val widthChanged = model.setAttributeValue("pageWidth", width.asText())
                    model.setAttributeValue("pageHeight", height.asText()) || widthChanged
                }
                "background", "backgroundGradient", "backgroundGradientDirection", "adaptiveColors" -> {
                    if (!value.isNull && (!value.isTextual || !SAFE_VIEW_VALUE.matches(value.asText()))) invalid()
                    model.setAttributeValue(property, value.takeUnless(JsonNode::isNull)?.asText())
                }
                "backgroundImage" -> {
                    // Shared external media is outside the room editor's contract.
                    if (!value.isNull) invalid()
                    model.setAttributeValue("backgroundImage", null)
                }
                "extFonts" -> {
                    if (!value.isArray || !value.isEmpty) invalid()
                    model.setAttributeValue("extFonts", null)
                }
                else -> invalid()
            }
            changed = updated || changed
        }
        return changed
    }

    private fun Element.directChild(tag: String): Element? = childElements().firstOrNull { it.tagName == tag }

    private fun Element.childElements(): Sequence<Element> = generateSequence(firstChild) { it.nextSibling }
        .filter { it.nodeType == Node.ELEMENT_NODE }.map { it as Element }

    private fun Element.setAttributeValue(key: String, value: String?): Boolean {
        val previous = getAttributeNode(key)?.value
        if (value == previous) return false
        if (value == null) removeAttribute(key) else {
            // These attributes came from JSON, so the XML input parser has not
            // checked their characters. Never materialize a snapshot it cannot read.
            if (!value.codePoints().allMatch(::isXmlCharacter)) invalid()
            setAttribute(key, value)
        }
        return true
    }

    private fun isXmlCharacter(code: Int): Boolean =
        code == 0x9 || code == 0xA || code == 0xD || code in 0x20..0xD7FF ||
            code in 0xE000..0xFFFD || code in 0x10000..0x10FFFF

    private fun serialize(document: Document): String {
        val factory = TransformerFactory.newDefaultInstance()
        factory.setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true)
        factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_DTD, "")
        factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_STYLESHEET, "")
        val writer = StringWriter()
        factory.newTransformer().apply {
            setOutputProperty(OutputKeys.OMIT_XML_DECLARATION, "yes")
            transform(DOMSource(document.documentElement), StreamResult(writer))
        }
        return writer.toString()
    }

    private fun invalid(): Nothing = throw ApiException(
        HttpStatus.BAD_REQUEST, "Изменение нарушает структуру схемы", code = "DIAGRAM_INVALID_DOCUMENT",
    )

    private companion object {
        const val MAX_GRAPH_DEPTH = 512
        val USER_OBJECTS = setOf("object", "UserObject")
        val TERMINALS = listOf("source", "target")
        val FLAG_DEFAULTS = mapOf("vertex" to 0, "edge" to 0, "connectable" to 1, "collapsed" to 0, "visible" to 1)
        val SAFE_VIEW_VALUE = Regex("[#a-zA-Z0-9_-]{0,32}")
    }
}

#!/usr/bin/env python3
"""Generate golden fixtures for exact page-number markers (issue #76).

Dev-only. Not part of the build; the generated files are committed.

The plugin asks docling-serve for markdown with a private page-break sentinel
(``md_page_break_placeholder``) plus the DoclingDocument JSON, and then works
out which page follows each sentinel from the JSON. This script builds small
DoclingDocuments with docling-core itself and records, for each one:

  doc.json     doc.export_to_dict()  (what docling-serve returns as json_content)
  sentinel.md  the markdown with our sentinel, exported the way docling-jobkit
               does it (save_as_markdown, image mode EMBEDDED, our placeholder)
  truth.json   {"firstPage": n | null, "breaks": [{"prev": a, "next": b}, ...]}
               taken from docling's own internal page-break markers, in the
               order they appear in the final markdown

plus test/fixtures/page-markers/fixtures.ts, which aggregates everything as
strings so the mocha tests can import it in Node and in the Zotero test bundle.

Run (from the repo root):

    python3 -m venv /tmp/dcvenv
    /tmp/dcvenv/bin/pip install "docling-core==2.108.0"
    /tmp/dcvenv/bin/python scripts/make-page-fixtures.py

To check another docling-core version against the committed rules (without
touching the committed fixtures), write to a scratch folder:

    /tmp/dcvenv-x/bin/python scripts/make-page-fixtures.py \
        --any-version --out /tmp/page-fixtures-x

The pinned version matters: the break rules live in docling-core's
transforms/serializer/common.py (_iterate_items, get_parts) and
markdown.py (MarkdownDocSerializer.serialize_doc).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import tempfile
from importlib.metadata import version
from pathlib import Path

from docling_core.transforms.serializer import markdown as md_mod
from docling_core.types.doc import (
    BoundingBox,
    ContentLayer,
    DocItemLabel,
    DoclingDocument,
    GroupLabel,
    ImageRefMode,
    ProvenanceItem,
    Size,
    TableCell,
    TableData,
)

EXPECTED_VERSION = "2.108.0"
SENTINEL = "<!-- zotero-docling:page-break -->"
MARKER_RE = re.compile(r"#_#_DOCLING_DOC_PAGE_BREAK_(\d+)_(\d+)_#_#")

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "test" / "fixtures" / "page-markers"


def prov(page: int) -> ProvenanceItem:
    return ProvenanceItem(
        page_no=page,
        bbox=BoundingBox(l=10, t=10, r=100, b=20),
        charspan=(0, 0),
    )


def new_doc(name: str, pages: list[int]) -> DoclingDocument:
    doc = DoclingDocument(name=name)
    for p in pages:
        doc.add_page(page_no=p, size=Size(width=600, height=800))
    return doc


def text(doc, page, s, **kw):
    return doc.add_text(label=DocItemLabel.TEXT, text=s, prov=prov(page), **kw)


def table(rows: list[list[str]]) -> TableData:
    cells = []
    for r, row in enumerate(rows):
        for c, val in enumerate(row):
            cells.append(
                TableCell(
                    text=val,
                    start_row_offset_idx=r,
                    end_row_offset_idx=r + 1,
                    start_col_offset_idx=c,
                    end_col_offset_idx=c + 1,
                    column_header=(r == 0),
                )
            )
    return TableData(num_rows=len(rows), num_cols=len(rows[0]), table_cells=cells)


# --------------------------------------------------------------------------
# Fixture documents
# --------------------------------------------------------------------------


def plain():
    doc = new_doc("plain", [1, 2, 3])
    doc.add_title(text="A title", prov=prov(1))
    text(doc, 1, "Page one text.")
    doc.add_heading(text="Section on two", prov=prov(2))
    text(doc, 2, "Page two text.")
    text(doc, 3, "Page three text.")
    return doc


def blank_page():
    doc = new_doc("blank_page", [1, 2, 3, 4, 5])
    text(doc, 1, "One.")
    text(doc, 2, "Two.")
    text(doc, 3, "Three.")
    # page 4 is blank
    text(doc, 5, "Five.")
    return doc


def starts_page_2():
    doc = new_doc("starts_page_2", [1, 2, 3])
    text(doc, 2, "First content is on page two.")
    text(doc, 3, "Then page three.")
    return doc


def list_spanning():
    doc = new_doc("list_spanning", [1, 2, 3, 4, 5])
    text(doc, 1, "Intro on one.")
    text(doc, 2, "Before the list on two.")
    lst = doc.add_list_group()
    doc.add_list_item(text="item a (p2)", prov=prov(2), parent=lst)
    doc.add_list_item(text="item b (p3)", prov=prov(3), parent=lst)
    doc.add_list_item(text="item c (p4)", prov=prov(4), parent=lst)
    text(doc, 4, "After the list on four.")
    text(doc, 5, "Five.")
    return doc


def list_spanning_first():
    # A list that spans pages before any top-level break was emitted.
    doc = new_doc("list_spanning_first", [1, 2, 3])
    lst = doc.add_list_group()
    doc.add_list_item(text="item a (p1)", prov=prov(1), parent=lst)
    doc.add_list_item(text="item b (p2)", prov=prov(2), parent=lst)
    doc.add_list_item(text="item c (p3)", prov=prov(3), parent=lst)
    text(doc, 3, "After the list.")
    return doc


def list_new_page():
    doc = new_doc("list_new_page", [1, 2, 3])
    text(doc, 1, "Text on one.")
    lst = doc.add_list_group()
    doc.add_list_item(text="first item starts page two", prov=prov(2), parent=lst)
    doc.add_list_item(text="second item (p2)", prov=prov(2), parent=lst)
    text(doc, 3, "Text on three.")
    return doc


def table_picture():
    doc = new_doc("table_picture", [1, 2, 3, 4])
    text(doc, 1, "Text on one.")
    cap = doc.add_text(label=DocItemLabel.CAPTION, text="Table 1: numbers", prov=prov(2))
    tbl = doc.add_table(data=table([["a", "b"], ["1", "2"]]), prov=prov(2), caption=cap)
    # Move the caption under the table, as the PDF pipeline does.
    doc.body.children = [c for c in doc.body.children if c.cref != cap.self_ref]
    cap.parent = tbl.get_ref()
    tbl.children.append(cap.get_ref())
    pic = doc.add_picture(prov=prov(3))
    pcap = doc.add_text(label=DocItemLabel.CAPTION, text="Figure 1: a picture", prov=prov(3), parent=pic)
    pic.captions.append(pcap.get_ref())
    # Text inside the picture on a later page: pictures are not traversed.
    text(doc, 4, "text inside the picture", parent=pic)
    text(doc, 3, "Text after the picture on three.")
    text(doc, 4, "Text on four.")
    return doc


def furniture():
    doc = new_doc("furniture", [1, 2, 3])
    for p in (1, 2, 3):
        doc.add_text(
            label=DocItemLabel.PAGE_HEADER,
            text=f"Running head {p}",
            prov=prov(p),
            content_layer=ContentLayer.FURNITURE,
        )
        text(doc, p, f"Body on {p}.")
        doc.add_text(
            label=DocItemLabel.PAGE_FOOTER,
            text=f"{p}",
            prov=prov(p),
            content_layer=ContentLayer.FURNITURE,
        )
    # Furniture-only page 4: no body content, so no break to it.
    doc.add_page(page_no=4, size=Size(width=600, height=800))
    doc.add_text(
        label=DocItemLabel.PAGE_FOOTER,
        text="4",
        prov=prov(4),
        content_layer=ContentLayer.FURNITURE,
    )
    return doc


def nested_group():
    doc = new_doc("nested_group", [1, 2, 3, 4, 5])
    sec = doc.add_group(label=GroupLabel.SECTION, name="section")
    text(doc, 1, "Section text on one.", parent=sec)
    text(doc, 2, "Section text on two.", parent=sec)
    lst = doc.add_list_group(parent=sec)
    doc.add_list_item(text="outer a (p2)", prov=prov(2), parent=lst)
    inner = doc.add_list_group(parent=lst)
    doc.add_list_item(text="inner a (p3)", prov=prov(3), parent=inner)
    doc.add_list_item(text="inner b (p3)", prov=prov(3), parent=inner)
    doc.add_list_item(text="outer b (p4)", prov=prov(4), parent=lst)
    para = doc.add_inline_group()
    text(doc, 4, "Inline run on four, ", parent=para)
    text(doc, 5, "continued on five.", parent=para)
    text(doc, 5, "Last on five.")
    return doc


def out_of_order():
    # Reading order may jump back (e.g. a float placed on an earlier page).
    doc = new_doc("out_of_order", [1, 2, 3])
    text(doc, 1, "One.")
    text(doc, 3, "Three.")
    text(doc, 2, "Two, read after three.")
    text(doc, 3, "Three again.")
    return doc


def single_page():
    doc = new_doc("single_page", [1])
    doc.add_title(text="Only page", prov=prov(1))
    text(doc, 1, "Some text.")
    return doc


def empty():
    doc = new_doc("empty", [1])
    doc.add_text(
        label=DocItemLabel.PAGE_HEADER,
        text="Only furniture",
        prov=prov(1),
        content_layer=ContentLayer.FURNITURE,
    )
    return doc


FIXTURES = [
    plain,
    blank_page,
    starts_page_2,
    list_spanning,
    list_spanning_first,
    list_new_page,
    table_picture,
    furniture,
    nested_group,
    out_of_order,
    single_page,
    empty,
]

# --------------------------------------------------------------------------
# Export
# --------------------------------------------------------------------------


def export_md(doc: DoclingDocument) -> str:
    """Markdown as docling-jobkit writes it (convert/export.py, export_md)."""
    with tempfile.TemporaryDirectory() as d:
        fname = Path(d) / "out.md"
        doc.save_as_markdown(
            filename=fname,
            artifacts_dir=Path("artifacts"),
            image_mode=ImageRefMode.EMBEDDED,
            page_break_placeholder=SENTINEL,
            compact_tables=False,
        )
        return fname.read_text(encoding="utf-8")


def export_raw(doc: DoclingDocument) -> str:
    """The same markdown, but keeping docling's internal break markers."""
    cls = md_mod.MarkdownDocSerializer
    original = cls.serialize_doc

    def keep_markers(self, *, parts, **kwargs):
        text_res = "\n\n".join([p.text for p in parts if p.text])
        return md_mod.create_ser_result(text=text_res, span_source=parts)

    cls.serialize_doc = keep_markers
    try:
        return export_md(doc)
    finally:
        cls.serialize_doc = original


def first_page(doc: DoclingDocument) -> int | None:
    # The top-level walk's first page: the first body DocItem with a prov,
    # pictures not traversed (as _iterate_items does).
    from docling_core.types.doc import DocItem

    for item, _ in doc.iterate_items(
        with_groups=True,
        included_content_layers={ContentLayer.BODY},
        traverse_pictures=False,
    ):
        if isinstance(item, DocItem) and item.prov:
            return item.prov[0].page_no
    return None


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument(
        "--any-version",
        action="store_true",
        help=f"run with a docling-core other than {EXPECTED_VERSION} (for comparing versions; needs --out)",
    )
    ap.add_argument("--out", type=Path, help="write the fixtures here instead of the repo")
    args = ap.parse_args()
    v = version("docling-core")
    if v != EXPECTED_VERSION and not args.any_version:
        print(f"docling-core {EXPECTED_VERSION} required, found {v}", file=sys.stderr)
        return 1
    if v != EXPECTED_VERSION and args.out is None:
        print("--any-version needs --out, so the committed fixtures stay 2.108.0", file=sys.stderr)
        return 1
    out_dir = args.out or OUT
    out_dir.mkdir(parents=True, exist_ok=True)
    aggregate = []
    for make in FIXTURES:
        doc = make()
        name = doc.name
        sentinel_md = export_md(doc)
        raw_md = export_raw(doc)
        breaks = [{"prev": int(a), "next": int(b)} for a, b in MARKER_RE.findall(raw_md)]
        # Self-check: our raw export differs from the real one only by the markers.
        if MARKER_RE.sub(SENTINEL, raw_md) != sentinel_md:
            print(f"{name}: raw and sentinel markdown disagree", file=sys.stderr)
            return 1
        if sentinel_md.count(SENTINEL) != len(breaks):
            print(f"{name}: sentinel count != break count", file=sys.stderr)
            return 1
        truth = {"firstPage": first_page(doc), "breaks": breaks}
        d = out_dir / name
        d.mkdir(exist_ok=True)
        doc_dict = doc.export_to_dict()
        (d / "doc.json").write_text(json.dumps(doc_dict, indent=2) + "\n", encoding="utf-8")
        (d / "sentinel.md").write_text(sentinel_md, encoding="utf-8")
        (d / "truth.json").write_text(json.dumps(truth, indent=2) + "\n", encoding="utf-8")
        aggregate.append({"name": name, "doc": doc_dict, "markdown": sentinel_md, "truth": truth})
        print(f"{name}: firstPage={truth['firstPage']} breaks={[(b['prev'], b['next']) for b in breaks]}")

    ts = (
        "// GENERATED by scripts/make-page-fixtures.py (docling-core "
        + v
        + "). Do not edit.\n"
        + "/* eslint-disable */\n"
        + "export interface PageMarkerFixture {\n"
        + "  name: string;\n"
        + "  doc: unknown;\n"
        + "  markdown: string;\n"
        + "  truth: {\n"
        + "    firstPage: number | null;\n"
        + "    breaks: { prev: number; next: number }[];\n"
        + "  };\n"
        + "}\n\n"
        + "export const PAGE_MARKER_FIXTURES: PageMarkerFixture[] = "
        + "[\n"
        + "".join(json.dumps(a, ensure_ascii=False) + ",\n" for a in aggregate)
        + "];\n"
    )
    (out_dir / "fixtures.ts").write_text(ts, encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())

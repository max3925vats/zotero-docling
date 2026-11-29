/**
 * Exact page-number markers for docling markdown (issue #76).
 *
 * docling-serve's `md_page_break_placeholder` puts one fixed string at every
 * page break, so the markdown alone can't tell which page follows. We send a
 * private sentinel instead and work out the page of each break from the
 * DoclingDocument JSON (`json_content`), by replaying how docling-core
 * (2.108.0, transforms/serializer/common.py and markdown.py) places breaks:
 *
 * - `_iterate_items` walks the body tree (groups included, body content layer
 *   only, picture children skipped except captions). A DocItem whose first
 *   prov is on a later page than the previous one gets a break `#/pb/<i>`
 *   before it. Before a list or inline group whose first item starts a later
 *   page it yields a look-ahead break with the *same* `#/pb/<i>` id.
 * - `get_parts` drops any node whose ref was already serialized (the shared
 *   `visited` set). Lists, inline groups and other groups are serialized by a
 *   nested `get_parts`, whose own walk restarts its page count and its break
 *   ids at 0. Break ids from different walks collide, so some breaks are
 *   dropped and some appear twice (e.g. a list spanning pages after an earlier
 *   break). We replay that exactly, because the k-th sentinel in the markdown
 *   is the k-th break that survived.
 *
 * Pure functions; no Zotero APIs.
 */

export const PAGE_BREAK_SENTINEL = "<!-- zotero-docling:page-break -->";

export interface PageBreak {
  prev: number;
  next: number;
}

export interface PageTransitions {
  /** Page of the first body item (the page the markdown starts on). */
  firstPage: number | null;
  /** Breaks in the order their sentinels appear in the markdown. */
  breaks: PageBreak[];
}

// DOCUMENT_TOKENS_EXPORT_LABELS (docling-core constants.py), the labels
// export_to_markdown includes by default. Text items with other labels are
// "excluded" (serialized empty).
const EXPORT_LABELS = new Set([
  "title",
  "document_index",
  "section_header",
  "paragraph",
  "table",
  "picture",
  "formula",
  "checkbox_unselected",
  "checkbox_selected",
  "text",
  "list_item",
  "code",
  "reference",
  "page_header",
  "page_footer",
  "key_value_region",
  "empty_value",
  "field_region",
  "field_item",
  "field_key",
  "field_value",
  "field_heading",
  "field_hint",
  "marker",
  "handwritten_text",
  "track",
  "footnote",
  "caption",
  "form",
]);

const DOC_ITEM_COLLECTIONS = new Set([
  "texts",
  "tables",
  "pictures",
  "key_value_items",
  "form_items",
  "field_regions",
  "field_items",
  "tracks",
]);

const FLOATING_COLLECTIONS = new Set([
  "tables",
  "pictures",
  "key_value_items",
  "form_items",
  "tracks",
]);

type Kind = "list" | "inline" | "group" | "doc";

interface Node {
  ref: string;
  kind: Kind;
  collection: string;
  layer: string;
  label: string;
  text: string;
  page: number | null;
  children: string[];
  captions: string[];
  footnotes: string[];
}

interface BreakNode {
  ref: string;
  kind: "break";
  prev: number;
  next: number;
}

type WalkNode = Node | BreakNode;

class Malformed extends Error {}

// Bounds so a hostile or broken JSON can't make us spin.
const MAX_STEPS = 5_000_000;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function refsOf(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Malformed("refs");
  return v.map((r) => {
    const ref = isObject(r) ? (r.$ref ?? r.cref) : undefined;
    if (typeof ref !== "string") throw new Malformed("ref");
    return ref;
  });
}

class DocModel {
  private cache = new Map<string, Node>();
  steps = 0;

  constructor(private doc: Record<string, unknown>) {}

  tick(): void {
    if (++this.steps > MAX_STEPS) throw new Malformed("too large");
  }

  resolve(ref: string): Node {
    const hit = this.cache.get(ref);
    if (hit) return hit;
    const m = /^#\/(body|furniture)$|^#\/([a-z_]+)\/(\d+)$/.exec(ref);
    if (!m) throw new Malformed(`bad ref ${ref}`);
    let raw: unknown;
    let collection: string;
    if (m[1]) {
      collection = m[1];
      raw = this.doc[collection];
    } else {
      collection = m[2];
      const list = Object.prototype.hasOwnProperty.call(this.doc, collection)
        ? this.doc[collection]
        : undefined;
      if (!Array.isArray(list)) throw new Malformed(`no ${collection}`);
      raw = list[Number(m[3])];
    }
    if (!isObject(raw)) throw new Malformed(`missing ${ref}`);

    const label = typeof raw.label === "string" ? raw.label : "";
    let kind: Kind;
    if (collection === "groups") {
      kind =
        label === "list" || label === "ordered_list"
          ? "list"
          : label === "inline"
            ? "inline"
            : "group";
    } else if (collection === "body" || collection === "furniture") {
      kind = "group";
    } else if (DOC_ITEM_COLLECTIONS.has(collection)) {
      kind = "doc";
    } else {
      throw new Malformed(`unknown collection ${collection}`);
    }

    let page: number | null = null;
    if (kind === "doc" && raw.prov !== undefined && raw.prov !== null) {
      if (!Array.isArray(raw.prov)) throw new Malformed("prov");
      if (raw.prov.length > 0) {
        const p0 = raw.prov[0];
        const n = isObject(p0) ? p0.page_no : undefined;
        if (typeof n !== "number" || !Number.isFinite(n))
          throw new Malformed("page_no");
        page = n;
      }
    }

    const defaultLayer = collection === "furniture" ? "furniture" : "body";
    const node: Node = {
      ref,
      kind,
      collection,
      layer:
        typeof raw.content_layer === "string"
          ? raw.content_layer
          : defaultLayer,
      label,
      text: typeof raw.text === "string" ? raw.text : "",
      page,
      children: refsOf(raw.children),
      captions: kind === "doc" ? refsOf(raw.captions) : [],
      footnotes: kind === "doc" ? refsOf(raw.footnotes) : [],
    };
    this.cache.set(ref, node);
    return node;
  }

  isText(n: Node): boolean {
    return n.kind === "doc" && n.collection === "texts";
  }

  isFloating(n: Node): boolean {
    return (
      n.kind === "doc" &&
      (FLOATING_COLLECTIONS.has(n.collection) ||
        (n.collection === "texts" && n.label === "code"))
    );
  }

  /** DoclingDocument.iterate_items(root, with_groups=True, ...). */
  *iterate(
    root: Node,
    layers: Set<string> | null,
    traversePictures: boolean,
    ancestors: Set<string> = new Set(),
  ): Generator<Node> {
    this.tick();
    if (ancestors.has(root.ref)) throw new Malformed("cycle");
    if (layers === null || layers.has(root.layer)) yield root;
    const isPicture = root.kind === "doc" && root.collection === "pictures";
    const allowed = isPicture ? new Set(root.captions) : null;
    ancestors.add(root.ref);
    for (const childRef of root.children) {
      if (allowed && !traversePictures && !allowed.has(childRef)) continue;
      yield* this.iterate(
        this.resolve(childRef),
        layers,
        traversePictures,
        ancestors,
      );
    }
    ancestors.delete(root.ref);
  }
}

const BODY_LAYER = new Set(["body"]);

/** docling-core `_iterate_items(..., add_page_breaks=True)`. */
function* iterateWithBreaks(
  m: DocModel,
  root: Node,
  localVisited: Set<string> = new Set(),
): Generator<WalkNode> {
  let prev: number | null = null;
  let i = 0;
  for (const item of m.iterate(root, BODY_LAYER, false)) {
    if (
      (item.kind === "list" || item.kind === "inline") &&
      !localVisited.has(item.ref)
    ) {
      // Look-ahead: if the group starts on a new page, the break goes before
      // the group node. Same id as the break the first item will get, and
      // prev is not updated.
      localVisited.add(item.ref);
      for (const it of iterateWithBreaks(m, item, localVisited)) {
        if (it.kind === "doc" && it.page !== null) {
          if (prev !== null && it.page > prev) {
            yield { ref: `#/pb/${i}`, kind: "break", prev, next: it.page };
          }
          break;
        }
      }
    } else if (item.kind === "doc" && item.page !== null) {
      if (prev === null || item.page > prev) {
        if (prev !== null) {
          yield { ref: `#/pb/${i}`, kind: "break", prev, next: item.page };
          i++;
        }
        prev = item.page;
      }
    }
    yield item;
  }
}

class Replay {
  readonly breaks: PageBreak[] = [];
  private captionRefs = new Set<string>();
  private footnoteRefs = new Set<string>();
  private satelliteDescendants = new Set<string>();

  constructor(private m: DocModel) {
    // _captions_of_some_item / _footnotes_of_some_item: all layers, pictures
    // traversed.
    const body = m.resolve("#/body");
    for (const item of m.iterate(body, null, true)) {
      item.captions.forEach((r) => this.captionRefs.add(r));
      item.footnotes.forEach((r) => this.footnoteRefs.add(r));
    }
    // _satellite_descendants: everything below a caption.
    for (const ref of this.captionRefs) {
      for (const node of m.iterate(m.resolve(ref), null, true)) {
        if (node.ref !== ref) this.satelliteDescendants.add(node.ref);
      }
    }
  }

  /**
   * True when some caption has content on a page other than its own.
   * docling-core before 2.102 walks a caption's children in the main body
   * walk (2.102+ walks them inside the caption), so such documents get
   * different breaks, often with the same count, depending on the version.
   */
  captionSpansPages(): boolean {
    for (const ref of this.captionRefs) {
      const cap = this.m.resolve(ref);
      for (const node of this.m.iterate(cap, null, true)) {
        if (node === cap || node.kind !== "doc" || node.page === null) continue;
        if (node.page !== cap.page) return true;
      }
    }
    return false;
  }

  private skipInWalk(node: WalkNode, root: Node | null): boolean {
    const nested = this.satelliteDescendants;
    return (
      nested.has(node.ref) &&
      (root === null ||
        (!nested.has(root.ref) && !this.captionRefs.has(root.ref)))
    );
  }

  /** DocSerializer.get_parts(item=root). */
  getParts(root: Node | null, visited: Set<string>): void {
    const start = root ?? this.m.resolve("#/body");
    for (const node of iterateWithBreaks(this.m, start)) {
      this.m.tick();
      if (visited.has(node.ref) || this.skipInWalk(node, root)) continue;
      visited.add(node.ref);
      this.serialize(node, visited);
    }
  }

  /** DocSerializer.serialize(item) for a non-body node. */
  serialize(node: WalkNode, visited: Set<string>): void {
    if (node.kind === "break") {
      this.breaks.push({ prev: node.prev, next: node.next });
      return;
    }
    visited.add(node.ref);
    const m = this.m;
    if (node.kind === "list" || node.kind === "inline") {
      this.getParts(node, visited);
    } else if (m.isText(node)) {
      if (this.captionRefs.has(node.ref) || this.footnoteRefs.has(node.ref))
        return;
      if (!EXPORT_LABELS.has(node.label)) return; // excluded
      if (node.text === "" && node.children.length === 1) {
        const child = m.resolve(node.children[0]);
        if (child.kind === "inline") this.serialize(child, visited);
      }
      // The text serializer takes `visited` as a named parameter, so the
      // captions of a code item get a fresh set.
      if (m.isFloating(node)) this.serializeCaptions(node, new Set());
    } else if (
      node.kind === "doc" &&
      (node.collection === "tables" || node.collection === "pictures")
    ) {
      this.serializeCaptions(node, visited);
    } else if (node.kind === "group" || node.collection === "tracks") {
      this.getParts(node, visited);
    }
  }

  private serializeCaptions(item: Node, visited: Set<string>): void {
    for (const ref of item.captions) {
      const cap = this.m.resolve(ref);
      if (!this.m.isText(cap) || cap.layer !== "body") continue;
      if (!EXPORT_LABELS.has(cap.label)) continue;
      this.getParts(cap, visited);
    }
  }
}

/**
 * The page the markdown starts on, and the (prev, next) page of each break in
 * the order docling-core 2.108 writes them into the markdown. Returns null if
 * `doc` doesn't look like a DoclingDocument. Never throws.
 */
export function pageTransitions(doc: unknown): PageTransitions | null {
  return analyse(doc)?.transitions ?? null;
}

function analyse(
  doc: unknown,
): { transitions: PageTransitions; captionSpansPages: boolean } | null {
  try {
    if (!isObject(doc) || !isObject(doc.body)) return null;
    const m = new DocModel(doc);
    const body = m.resolve("#/body");

    let firstPage: number | null = null;
    for (const item of m.iterate(body, BODY_LAYER, false)) {
      if (item.kind === "doc" && item.page !== null) {
        firstPage = item.page;
        break;
      }
    }

    const replay = new Replay(m);
    replay.getParts(null, new Set([body.ref]));
    return {
      transitions: { firstPage, breaks: replay.breaks },
      captionSpansPages: replay.captionSpansPages(),
    };
  } catch {
    return null;
  }
}

function renderMarker(format: string, page: number): string {
  return format.split("{page}").join(String(page));
}

const LEADING_BLANK = /^(?:[ \t]*\r?\n)+/;

export interface NumberedMarkdown {
  markdown: string;
  /** True when page markers were written; false when none were. */
  exact: boolean;
  /** Sentinels found in the markdown. */
  sentinels: number;
  /** Page breaks found in the JSON; null if it couldn't be read. */
  breaks: number | null;
  /**
   * A caption has content on another page. docling-core versions number
   * those breaks differently, so no page numbers are written.
   */
  captionSpansPages: boolean;
}

/**
 * Replace the page-break sentinels docling wrote into `md` with page markers
 * built from `format` (`{page}` = PDF page number), and put the first page's
 * marker at the top.
 *
 * Only when the JSON's breaks match the sentinels one to one and no caption
 * has content on another page (`exact`): each break gets a marker for every
 * page after the last one marked, up to its next page (a jump 3 → 5 gives 4
 * and 5; a break docling repeats gives nothing). Otherwise the page numbers can't be known, so none are written:
 * the sentinels are removed and `exact` is false.
 */
export function numberPageBreaks(
  md: string,
  doc: unknown,
  format: string,
): NumberedMarkdown {
  // All-CRLF markdown is worked on as LF and turned back into CRLF. Mixed
  // endings are left as they are (only the lines we add are LF), so a lone
  // LF never becomes CRLF.
  const crlf = md.includes("\r\n") && !/(?:^|[^\r])\n/.test(md);
  const text = crlf ? md.replace(/\r\n/g, "\n") : md;
  const pieces = text.split(PAGE_BREAK_SENTINEL);
  const sentinels = pieces.length - 1;

  const a = analyse(doc);
  const t = a?.transitions ?? null;
  const captionSpansPages = a?.captionSpansPages ?? false;
  const exact =
    t !== null && t.breaks.length === sentinels && !captionSpansPages;

  // Pages to mark at the top (index 0) and at each sentinel (index k + 1).
  const pagesAt: number[][] = [];
  if (exact) {
    let current = t.firstPage;
    pagesAt.push(current === null ? [] : [current]);
    for (const b of t.breaks) {
      const pages: number[] = [];
      if (current === null) {
        pages.push(b.next);
        current = b.next;
      } else {
        for (let p = current + 1; p <= b.next; p++) pages.push(p);
        current = Math.max(current, b.next);
      }
      pagesAt.push(pages);
    }
  } else {
    // Never guess: no markers anywhere, the sentinels are just removed.
    for (let k = 0; k <= sentinels; k++) pagesAt.push([]);
  }

  const hasContent = text.trim() !== "";
  // Collect the output in parts and join once: re-trimming one growing string
  // at every sentinel is quadratic (minutes for a 400-page, 40 MB result).
  const parts: string[] = [];
  // Drop trailing whitespace from the output so far. trimEnd() strips the
  // same characters as /\s+$/ but scans from the end.
  const trimTail = (): void => {
    while (parts.length > 0) {
      const last = parts[parts.length - 1].trimEnd();
      if (last) {
        parts[parts.length - 1] = last;
        return;
      }
      parts.pop();
    }
  };
  for (let k = 0; k < pieces.length; k++) {
    let piece = pieces[k];
    const block = pagesAt[k].map((p) => renderMarker(format, p)).join("\n\n");
    if (k > 0) {
      trimTail();
      piece = piece.replace(LEADING_BLANK, "");
      if (block) {
        if (parts.length > 0) parts.push("\n\n");
        parts.push(block);
        if (piece.trim()) parts.push("\n\n");
        else piece = piece.trim() === "" && piece.includes("\n") ? "\n" : "";
      } else if (parts.length > 0 && piece.trim()) {
        parts.push("\n\n");
      }
    } else if (block && hasContent) {
      piece = piece.replace(LEADING_BLANK, "");
      if (piece.trim()) parts.push(block, "\n\n");
      else {
        parts.push(block);
        piece = "";
      }
    }
    parts.push(piece);
  }
  let out = parts.join("");
  // Removing a trailing sentinel shouldn't cost the file its final newline.
  if (!exact && out && !out.endsWith("\n") && text.endsWith("\n")) out += "\n";

  return {
    markdown: crlf ? out.replace(/\n/g, "\r\n") : out,
    exact,
    sentinels,
    breaks: t === null ? null : t.breaks.length,
    captionSpansPages,
  };
}

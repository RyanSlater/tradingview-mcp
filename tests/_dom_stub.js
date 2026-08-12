/**
 * Minimal DOM stub shared by the Pine editor-chrome test suites.
 *
 * The repo carries no DOM dependency (and no devDependencies at all), so the
 * in-page source is materialized with `new Function` and driven against this
 * stub. It implements only the selector forms EDITOR_CHROME_JS actually uses:
 * tag, .class, [attr="v"], [attr*="v"], comma groups, and a single descendant
 * combinator. Ground truth for every fixture shape was captured from the live
 * app (TV Desktop 3.3.0.7992).
 *
 * Extracted 2026-08-04 so the overlay-host suite and the chrome suite share ONE
 * stub — a private copy per suite is exactly how the h2 selector drift went
 * unnoticed in scripts/pine_push.js.
 */

// ── Minimal DOM stub ────────────────────────────────────────────────────────
// Supports: tag, .class, [attr="v"], [attr*="v"], comma groups, and a single
// descendant combinator — the complete set used by EDITOR_CHROME_JS.
class El {
  constructor(tag, {
    cls = '', attrs = {}, text = '', visible = true, children = [],
    width, height, detached = false, rect, onEvent,
  } = {}) {
    this.tagName = tag.toUpperCase();
    this.className = cls;
    this.attrs = { ...attrs, class: cls };
    this.ownText = text;
    this.visible = visible;
    this.children = children;
    this.parentElement = null;
    this.clickCount = 0;
    // Geometry: the host resolver excludes zero-area Monaco nodes (the detached
    // phantom). Default to a non-zero box for visible elements so existing
    // fixtures behave as before; fixtures set width/height 0 to model a phantom.
    this._width = width;
    this._height = height;
    // `detached` models a node that is NOT in the document tree — document
    // .contains() returns false for it, which is how the real phantom is caught.
    this.detached = detached;
    // Viewport geometry, for the flows that hand COORDINATES to a CDP trusted
    // click (the legend fallback route, 2026-08-11). `rect` is {left,top,width,
    // height}; omitted, it derives from the visibility/size model above so
    // pre-existing fixtures keep a sane non-zero box.
    this._rect = rect;
    // Hover-reveal fixtures: TradingView mounts the legend row's control strip
    // in response to pointer events, so a fixture must be able to react to them.
    this.onEvent = onEvent;
    this.events = [];
    for (const c of children) c.parentElement = this;
  }
  click() { this.clickCount++; }
  // Events BUBBLE to ancestors, like the real thing. The legend's hover reveal
  // is mounted by a handler on the ROW while the node that matched the study
  // name can be a descendant span — a non-bubbling stub would report "controls
  // never appeared" for a DOM that works live.
  dispatchEvent(ev) {
    const type = ev && ev.type;
    let node = this;
    while (node) {
      node.events.push(type);
      if (node.onEvent) node.onEvent(type, node);
      node = node.parentElement;
    }
    return true;
  }
  getBoundingClientRect() {
    const r = this._rect || { left: 0, top: 0, width: this.offsetWidth, height: this.offsetHeight };
    const width = r.width ?? 0, height = r.height ?? 0;
    const left = r.left ?? 0, top = r.top ?? 0;
    return { x: left, y: top, left, top, width, height, right: left + width, bottom: top + height };
  }
  get offsetParent() { return this.visible ? {} : null; }
  get offsetWidth() { return this._width !== undefined ? this._width : (this.visible ? 800 : 0); }
  get offsetHeight() { return this._height !== undefined ? this._height : (this.visible ? 200 : 0); }
  get textContent() {
    return this.ownText + this.children.map((c) => c.textContent).join('');
  }
  getAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n) ? this.attrs[n] : null; }
  descendants() {
    const out = [];
    for (const c of this.children) { out.push(c); out.push(...c.descendants()); }
    return out;
  }
  matchesSimple(sel) {
    sel = sel.trim();
    let m;
    if ((m = sel.match(/^\[([\w-]+)\*="([^"]*)"\]$/))) {
      const v = this.getAttribute(m[1]);
      return typeof v === 'string' && v.includes(m[2]);
    }
    if ((m = sel.match(/^\[([\w-]+)="([^"]*)"\]$/))) return this.getAttribute(m[1]) === m[2];
    if ((m = sel.match(/^\[([\w-]+)\]$/))) return this.getAttribute(m[1]) != null;
    if ((m = sel.match(/^\.([\w-]+)$/))) return String(this.className).split(/\s+/).includes(m[1]);
    if ((m = sel.match(/^([a-zA-Z0-9]+)$/))) return this.tagName === m[1].toUpperCase();
    // compound like h2[class*="label"] or .monaco-editor.pine-editor-monaco
    const parts = sel.match(/^[a-zA-Z0-9]+|\.[\w-]+|\[[^\]]+\]/g) || [];
    return parts.length > 0 && parts.every((p) => this.matchesSimple(p));
  }
  matches(sel) {
    return sel.split(',').some((group) => {
      const steps = group.trim().split(/\s+(?![^[]*\])/);
      if (!this.matchesSimple(steps[steps.length - 1])) return false;
      if (steps.length === 1) return true;
      let anc = this.parentElement;
      while (anc) { if (anc.matchesSimple(steps[0])) return true; anc = anc.parentElement; }
      return false;
    });
  }
  querySelectorAll(sel) { return this.descendants().filter((e) => e.matches(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  closest(sel) {
    let n = this;
    while (n) { if (n.matches(sel)) return n; n = n.parentElement; }
    return null;
  }
  // Node.contains — true for self and any descendant. Used by the nearest-host
  // rule that decides which editor presentation OWNS a title/badge element.
  contains(other) {
    let n = other;
    while (n) { if (n === this) return true; n = n.parentElement; }
    return false;
  }
}

function mountDocument(root, { detachedNodes = [] } = {}) {
  const doc = {
    body: root,
    querySelectorAll: (s) => [
      ...root.querySelectorAll(s),
      ...detachedNodes.filter((n) => n.matches(s)),
    ],
    querySelector: (s) => doc.querySelectorAll(s)[0] || null,
    // Detached nodes are reachable by query (Monaco's registry and a
    // document-wide selector both still see them) but are NOT in the tree.
    contains: (n) => {
      if (detachedNodes.includes(n)) return false;
      let cur = n;
      while (cur) { if (cur === root) return true; cur = cur.parentElement; }
      return false;
    },
  };
  globalThis.document = doc;
  return doc;
}

export { El, mountDocument };

// The character graph: which characters share a component, which words contain
// them, and which lesson they came from. Built in the browser from the word
// list each time it changes, so there's no separate graph to keep in sync.
//
// Node ids:  "c:清" a character or component   "w:清楚" a multi-character word
//            "s:Bài 5" a lesson (context source)
// A component that is also a character you learned (青) is one node, not two.
//
// Top half: plain data functions (also loadable from Node for testing).
// Bottom half: GraphView, a small canvas force layout with pan, zoom and drag.

const HAN_CHAR = /\p{Script=Han}/u;

function hanCharsOf(text) {
  return [...new Set([...String(text || "")].filter((c) => HAN_CHAR.test(c)))];
}

// Components change shape by position (水 -> 氵). Both shapes are one node, so
// 水 itself is linked to every 氵 character. 阝, 月 and 王 are left out: each
// stands for two different originals, so merging them would create false links.
const PART_FORMS = {
  水: "氵氺", 人: "亻", 手: "扌龵", 心: "忄⺗㣺", 言: "讠訁", 金: "钅釒", 食: "饣飠", 火: "灬", 衣: "衤",
  示: "礻", 犬: "犭", 刀: "刂", 糸: "纟糹", 艹: "艸⺾", 辶: "⻌⻍辵", 竹: "⺮", 攵: "攴", 牛: "牜",
  足: "𧾷⻊", 爪: "爫⺤", 罒: "⺲", 小: "⺌",
};
const CANONICAL = new Map();
Object.entries(PART_FORMS).forEach(([main, forms]) => [...forms].forEach((f) => CANONICAL.set(f, main)));

function canonicalPart(part) {
  return CANONICAL.get(part) || part;
}

// Every sentence known for an entry: [{ sentence, source }], saved one first.
function contextsOf(entry) {
  const bySentence = new Map();
  if (entry.sentence) bySentence.set(entry.sentence, { sentence: entry.sentence, source: "" });
  (entry.contexts || []).forEach((c) => {
    const known = bySentence.get(c.sentence);
    if (!known) bySentence.set(c.sentence, { sentence: c.sentence, source: c.source || "" });
    else if (!known.source) known.source = c.source || "";
  });
  return [...bySentence.values()];
}

function entryNodeId(entry) {
  return [...entry.char].length === 1 ? `c:${entry.char}` : `w:${entry.char}`;
}

// Returns { nodes: Map(id -> node), chars: Map(char -> [parts]) }. A node is
// { id, kind: "char"|"word"|"source", label, entry, inBase, forms, meaning, links }
// where links is a Map(otherId -> "part"|"whole"|"word"|"char"|"source") saying
// what the *other* node is to this one.
function buildGraph(entries) {
  const nodes = new Map();
  const chars = new Map();
  const node = (id, kind, label) => {
    if (!nodes.has(id)) {
      nodes.set(id, { id, kind, label, entry: null, inBase: false, forms: new Set(), meaning: "", links: new Map() });
    }
    return nodes.get(id);
  };
  const link = (a, b, bToA, aToB) => {
    if (a === b) return;
    a.links.set(b.id, bToA);
    b.links.set(a.id, aToB);
  };

  entries.forEach((entry) => {
    const own = node(entryNodeId(entry), [...entry.char].length === 1 ? "char" : "word", entry.char);
    own.entry = own.entry || entry;
    own.inBase = true;
    hanCharsOf(entry.char).forEach((ch) => {
      const charNode = node(`c:${ch}`, "char", ch);
      charNode.inBase = true;
      if (own.kind === "word") link(own, charNode, "char", "word");
      const parts = entry.components && entry.components[ch];
      if (parts && !(chars.get(ch) || []).length) chars.set(ch, parts);
    });
    contextsOf(entry).forEach((c) => {
      if (c.source) link(own, node(`s:${c.source}`, "source", c.source), "source", "word");
    });
  });

  chars.forEach((parts, ch) => {
    parts.forEach((p) => {
      const main = canonicalPart(p.part);
      if (main === ch) return;
      const partNode = node(`c:${main}`, "char", main);
      if (p.part !== main) partNode.forms.add(p.part);
      if (!partNode.meaning) partNode.meaning = p.meaning || "";
      const charNode = nodes.get(`c:${ch}`);
      // 林 lists 木 twice in some analyses; a component of a component must not flip.
      if (charNode.links.get(partNode.id) !== "whole") link(charNode, partNode, "part", "whole");
    });
  });
  return { nodes, chars };
}

function linkedIds(graph, id, relation) {
  const n = graph.nodes.get(id);
  return n ? [...n.links].filter(([, rel]) => rel === relation).map(([other]) => other) : [];
}

// "氵 (水)" for parts with a positional form, otherwise just the glyph.
function nodeLabel(n) {
  return n.forms && n.forms.size ? `${n.label} (${[...n.forms].join("")})` : n.label;
}

// Characters built from the component, or [] if it isn't used as one.
function familyOf(graph, part) {
  return linkedIds(graph, `c:${canonicalPart(part)}`, "whole").map((id) => graph.nodes.get(id).label);
}

// Components shared by at least `min` characters, biggest family first.
function families(graph, min = 2) {
  const list = [];
  graph.nodes.forEach((n) => {
    if (n.kind !== "char") return;
    const members = familyOf(graph, n.label);
    if (members.length >= min) list.push({ part: n.label, node: n, members });
  });
  return list.sort((a, b) => b.members.length - a.members.length || (a.part < b.part ? -1 : 1));
}

// Characters sharing a component with `ch`, closest first. Sharing a rare
// component (青) says more than sharing a common one (氵), so each shared
// component counts 1 / family size, and more if it carries the sound.
function siblingsOf(graph, ch) {
  const scores = new Map();
  (graph.chars.get(ch) || []).forEach((p) => {
    const family = familyOf(graph, p.part);
    const weight = (p.role === "sound" || p.role === "both" ? 2 : 1) / family.length;
    family.forEach((other) => {
      if (other !== ch) scores.set(other, (scores.get(other) || 0) + weight);
    });
  });
  return [...scores].sort((a, b) => b[1] - a[1]).map(([other]) => other);
}

// What adding words changed: for each component of a newly added character, who
// was already in that family. Returns { newChars, joined: [{ part, added,
// existing }], started: [part...] } with `joined` sorted by most existing.
function graphDiff(before, after) {
  const newChars = [...after.chars.keys()].filter((ch) => {
    const old = before.nodes.get(`c:${ch}`);
    return !old || !old.inBase;
  });
  const byPart = new Map();
  newChars.forEach((ch) =>
    new Set((after.chars.get(ch) || []).map((p) => canonicalPart(p.part))).forEach((part) => {
      if (part === ch) return;
      if (!byPart.has(part)) byPart.set(part, []);
      byPart.get(part).push(ch);
    })
  );
  const joined = [];
  const started = [];
  byPart.forEach((added, part) => {
    const existing = familyOf(after, part).filter((ch) => !added.includes(ch));
    if (existing.length || added.length > 1) joined.push({ part, added, existing });
    else started.push(part);
  });
  joined.sort((a, b) => b.existing.length - a.existing.length);
  return { newChars, joined, started };
}

// The part of the graph around one node: its direct links, plus (for a
// character) the siblings reached through its components. Capped so a 60-word
// lesson or a very common component stays readable.
function neighbourhood(graph, id, max = 45) {
  const center = graph.nodes.get(id);
  if (!center) return { nodes: [], edges: [] };
  const ids = new Set([id, ...[...center.links.keys()].slice(0, max)]);
  const through = center.kind === "word" ? linkedIds(graph, id, "char") : [id];
  const parts = through.flatMap((c) => linkedIds(graph, c, "part"));
  parts.forEach((p) => ids.size < max && ids.add(p));
  if (center.kind !== "source") {
    // Take turns between components so one huge family doesn't use all the room.
    const queues = parts.map((p) => linkedIds(graph, p, "whole").filter((c) => !ids.has(c)));
    while (ids.size < max && queues.some((q) => q.length)) {
      queues.forEach((q) => q.length && ids.size < max && ids.add(q.shift()));
    }
  }
  return subgraph(graph, ids);
}

// All characters and components that are linked to each other, without words
// and lessons, which would bury the structure.
function overview(graph) {
  const ids = new Set();
  families(graph, 2).forEach((f) => {
    ids.add(`c:${f.part}`);
    f.members.forEach((ch) => ids.add(`c:${ch}`));
  });
  return subgraph(graph, ids);
}

function subgraph(graph, ids) {
  const nodes = [...ids].map((i) => graph.nodes.get(i));
  const edges = [];
  nodes.forEach((n) =>
    n.links.forEach((rel, other) => {
      if (n.id < other && ids.has(other)) edges.push({ a: n.id, b: other, rel });
    })
  );
  return { nodes, edges };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    buildGraph, familyOf, families, siblingsOf, graphDiff, neighbourhood, overview, contextsOf, canonicalPart, hanCharsOf,
  };
}

// ---------- canvas view ----------

// Draws { nodes, edges } on a canvas with a force layout. `colorOf(node)` gives
// the ring colour, `onSelect(id)` runs when a node is clicked.
class GraphView {
  constructor(canvas, { colorOf, onSelect }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.colorOf = colorOf;
    this.onSelect = onSelect;
    this.points = [];
    this.edges = [];
    this.focusId = null;
    this.view = { x: 0, y: 0, k: 1 };
    this.frame = null;
    this.heat = 0;
    this.pointers = new Map();
    this.bind();
  }

  show({ nodes, edges }, focusId) {
    const old = new Map(this.points.map((p) => [p.node.id, p]));
    this.focusId = focusId || null;
    this.points = nodes.map((node, i) => {
      // Nodes that were already on screen start where they were, so moving
      // from one character to the next reads as one continuous map.
      const prev = old.get(node.id);
      const angle = i * 2.4; // golden angle spiral: an even, repeatable start
      const r = 14 * Math.sqrt(i);
      return {
        node,
        x: prev ? prev.x : Math.cos(angle) * r,
        y: prev ? prev.y : Math.sin(angle) * r,
        vx: 0,
        vy: 0,
        r: this.radius(node),
        degree: 0,
      };
    });
    const index = new Map(this.points.map((p) => [p.node.id, p]));
    this.edges = edges.map((e) => ({ a: index.get(e.a), b: index.get(e.b), rel: e.rel }));
    this.edges.forEach((e) => {
      e.a.degree++;
      e.b.degree++;
    });
    this.autoFit = true;
    this.readColors();
    // Settle most of the way before the first paint, then animate the rest.
    this.heat = 1;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const steps = still ? 260 : nodes.length > 200 ? 60 : 90;
    for (let i = 0; i < steps; i++) this.step();
    if (still) this.heat = 0;
    this.start();
  }

  radius(node) {
    if (node.id === this.focusId) return 26;
    if (node.kind === "word") return 12 + [...node.label].length * 6;
    if (node.kind === "source") return 16;
    return 17;
  }

  readColors() {
    const css = getComputedStyle(this.canvas);
    const get = (name) => css.getPropertyValue(name).trim();
    this.colors = { text: get("--text"), subtle: get("--subtle"), card: get("--card"), border: get("--border"), accent: get("--accent") };
    this.font = css.fontFamily;
  }

  refreshTheme() {
    if (!this.canvas.clientWidth) return;
    this.readColors();
    this.start();
  }

  step() {
    const pts = this.points;
    const spread = pts.length > 120 ? 1100 : 2600;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      for (let j = i + 1; j < pts.length; j++) {
        const b = pts[j];
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        let d2 = dx * dx + dy * dy;
        if (d2 > 90000) continue; // too far apart to matter
        if (d2 < 1) {
          dx = 0.5 + (i % 3);
          dy = 0.5 + (j % 3);
          d2 = dx * dx + dy * dy;
        }
        const d = Math.sqrt(d2);
        const overlap = Math.max(0, a.r + b.r + 8 - d);
        const f = (spread / d2 + overlap * 0.35) / d;
        a.vx += dx * f;
        a.vy += dy * f;
        b.vx -= dx * f;
        b.vy -= dy * f;
      }
    }
    this.edges.forEach(({ a, b }) => {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const pull = ((d - (a.r + b.r + 34)) / d) * 0.12;
      // A hub with 40 links shouldn't be dragged around by each of them.
      const wa = b.degree / (a.degree + b.degree);
      a.vx += dx * pull * wa * 2;
      a.vy += dy * pull * wa * 2;
      b.vx -= dx * pull * (1 - wa) * 2;
      b.vy -= dy * pull * (1 - wa) * 2;
    });
    pts.forEach((p) => {
      const isFocus = p.node.id === this.focusId;
      p.vx -= p.x * (isFocus ? 0.2 : 0.012);
      p.vy -= p.y * (isFocus ? 0.2 : 0.012);
      if (p !== this.dragged) {
        p.x += Math.max(-30, Math.min(30, p.vx * this.heat));
        p.y += Math.max(-30, Math.min(30, p.vy * this.heat));
      }
      p.vx *= 0.55;
      p.vy *= 0.55;
    });
    this.heat *= 0.985;
  }

  start() {
    if (this.frame) return;
    const tick = () => {
      this.frame = null;
      if (!this.canvas.clientWidth) return; // screen hidden: stop working
      const moving = this.heat > 0.03;
      if (moving) this.step();
      this.draw();
      if (moving) this.frame = requestAnimationFrame(tick);
    };
    this.frame = requestAnimationFrame(tick);
  }

  fit() {
    if (!this.points.length) return;
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    this.points.forEach((p) => {
      x0 = Math.min(x0, p.x - p.r);
      y0 = Math.min(y0, p.y - p.r);
      x1 = Math.max(x1, p.x + p.r);
      y1 = Math.max(y1, p.y + p.r);
    });
    const k = Math.min(1.5, this.canvas.clientWidth / (x1 - x0 + 24), this.canvas.clientHeight / (y1 - y0 + 24));
    this.view = { k, x: (-(x0 + x1) / 2) * k, y: (-(y0 + y1) / 2) * k };
  }

  draw() {
    const { canvas, ctx } = this;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    if (this.autoFit) this.fit();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.translate(w / 2 + this.view.x, h / 2 + this.view.y);
    ctx.scale(this.view.k, this.view.k);

    this.edges.forEach(({ a, b }) => {
      const near = a.node.id === this.focusId || b.node.id === this.focusId;
      ctx.strokeStyle = near ? this.colors.accent : this.colors.subtle;
      ctx.globalAlpha = near ? 0.75 : 0.35;
      ctx.lineWidth = near ? 1.6 : 1;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    });
    ctx.globalAlpha = 1;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    this.points.forEach((p) => {
      const { node } = p;
      ctx.beginPath();
      if (node.kind === "char") ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      else ctx.roundRect(p.x - p.r, p.y - 13, p.r * 2, 26, node.kind === "source" ? 4 : 13);
      ctx.fillStyle = this.colors.card;
      ctx.fill();
      ctx.lineWidth = node.id === this.focusId ? 3.5 : 2;
      ctx.strokeStyle = this.colorOf(node);
      ctx.setLineDash(node.kind === "char" && !node.inBase ? [4, 3] : []); // component only
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = this.colors.text;
      const size = node.id === this.focusId && node.kind === "char" ? 28 : node.kind === "char" ? 19 : node.kind === "word" ? 14 : 11;
      ctx.font = `${size}px ${this.font}`;
      ctx.fillText(node.kind === "source" ? "📖" : node.label, p.x, p.y + 1);
    });
  }

  // ----- pointer input -----

  toGraph(e) {
    const box = this.canvas.getBoundingClientRect();
    const sx = e.clientX - box.left - box.width / 2;
    const sy = e.clientY - box.top - box.height / 2;
    return { sx, sy, x: (sx - this.view.x) / this.view.k, y: (sy - this.view.y) / this.view.k };
  }

  hit({ x, y }) {
    return [...this.points].reverse().find((p) =>
      p.node.kind === "char" ? Math.hypot(p.x - x, p.y - y) <= p.r + 3 : Math.abs(p.x - x) <= p.r && Math.abs(p.y - y) <= 15
    );
  }

  zoomAt(sx, sy, factor) {
    const k = Math.max(0.15, Math.min(4, this.view.k * factor));
    const f = k / this.view.k;
    this.view = { k, x: sx - (sx - this.view.x) * f, y: sy - (sy - this.view.y) * f };
    this.autoFit = false;
    this.start();
  }

  bind() {
    const c = this.canvas;
    c.addEventListener("wheel", (e) => {
      e.preventDefault();
      const { sx, sy } = this.toGraph(e);
      this.zoomAt(sx, sy, Math.exp(-e.deltaY * 0.0015));
    }, { passive: false });
    c.addEventListener("pointerdown", (e) => {
      c.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this.moved = this.pointers.size > 1;
      this.downAt = { x: e.clientX, y: e.clientY };
      this.dragged = this.pointers.size === 1 ? this.hit(this.toGraph(e)) || null : null;
    });
    c.addEventListener("pointermove", (e) => {
      const last = this.pointers.get(e.pointerId);
      if (!last) {
        c.style.cursor = this.hit(this.toGraph(e)) ? "pointer" : "grab";
        return;
      }
      if (this.pointers.size === 2) {
        const other = [...this.pointers].find(([id]) => id !== e.pointerId)[1];
        const before = Math.hypot(last.x - other.x, last.y - other.y) || 1;
        const after = Math.hypot(e.clientX - other.x, e.clientY - other.y);
        const mid = this.toGraph({ clientX: (e.clientX + other.x) / 2, clientY: (e.clientY + other.y) / 2 });
        this.zoomAt(mid.sx, mid.sy, after / before);
      } else if (this.moved || Math.hypot(e.clientX - this.downAt.x, e.clientY - this.downAt.y) > 5) {
        this.moved = true;
        this.autoFit = false;
        if (this.dragged) {
          const { x, y } = this.toGraph(e);
          this.dragged.x = x;
          this.dragged.y = y;
          this.heat = Math.max(this.heat, 0.3);
        } else {
          this.view.x += e.clientX - last.x;
          this.view.y += e.clientY - last.y;
        }
        this.start();
      }
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    });
    const end = (e) => {
      if (!this.pointers.delete(e.pointerId)) return;
      const clicked = !this.moved && e.type === "pointerup" ? this.dragged : null;
      this.dragged = null;
      if (clicked) this.onSelect(clicked.node.id);
    };
    c.addEventListener("pointerup", end);
    c.addEventListener("pointercancel", end);
    window.addEventListener("resize", () => this.start());
  }
}

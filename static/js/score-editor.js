// Click-to-edit for the full score.
//
// The score shown on the page is rendered by OpenSheetMusicDisplay (OSMD) from MusicXML. This module
// lets the user click a note, change its pitch / length or turn it into a rest, and keeps the MusicXML
// text in sync. After every edit it (1) reports the new XML through `onChange` (used for playback,
// downloads and posting) and (2) re-renders the score with the same note still selected.
//
// Editing rules keep every measure's total length unchanged: lengthening a note takes time from the
// notes / rests after it in the same measure, shortening one leaves a rest behind.
//
// Durations are in sixteenth notes: the server writes <divisions>4</divisions>.

const VALID = [1, 2, 3, 4, 6, 8, 12, 16];
const LENGTH_LABEL = {
  16: "Whole",
  12: "Dotted half",
  8: "Half",
  6: "Dotted quarter",
  4: "Quarter",
  3: "Dotted eighth",
  2: "Eighth",
  1: "Sixteenth",
};
const TYPE_BY_UNITS = {
  1: ["16th", false],
  2: ["eighth", false],
  3: ["eighth", true],
  4: ["quarter", false],
  6: ["quarter", true],
  8: ["half", false],
  12: ["half", true],
  16: ["whole", false],
};
const STEP_SEMI = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const SHARP_NAMES = [["C", 0], ["C", 1], ["D", 0], ["D", 1], ["E", 0], ["F", 0], ["F", 1], ["G", 0], ["G", 1], ["A", 0], ["A", 1], ["B", 0]];
const FLAT_NAMES = [["C", 0], ["D", -1], ["D", 0], ["E", -1], ["E", 0], ["F", 0], ["G", -1], ["G", 0], ["A", -1], ["A", 0], ["B", -1], ["B", 0]];
const MIN_MIDI = 21;
const MAX_MIDI = 108;

// --- tiny XML helpers -----------------------------------------------------------------
const child = (el, tag) => [...el.children].find((c) => c.tagName === tag) || null;
const childrenOf = (el, tag) => [...el.children].filter((c) => c.tagName === tag);
const num = (el, tag, fallback = 0) => {
  const c = child(el, tag);
  return c ? parseInt(c.textContent, 10) || fallback : fallback;
};

function midiOf(note) {
  const p = child(note, "pitch");
  if (!p) return null;
  return (num(p, "octave", 4) + 1) * 12 + STEP_SEMI[child(p, "step").textContent] + num(p, "alter", 0);
}

function pitchName(midi, flats) {
  const [step, alter] = (flats ? FLAT_NAMES : SHARP_NAMES)[((midi % 12) + 12) % 12];
  return `${step}${alter > 0 ? "♯" : alter < 0 ? "♭" : ""}${Math.floor(midi / 12) - 1}`;
}

// The notes of a measure grouped into "slots": one slot is a single note, a chord (all its notes) or a rest.
function slotsOf(measureEl) {
  const slots = [];
  let cursor = 0;
  for (const el of measureEl.children) {
    if (el.tagName === "note") {
      const dur = num(el, "duration");
      if (child(el, "chord") && slots.length) {
        slots[slots.length - 1].els.push(el);
        continue;
      }
      slots.push({ els: [el], onset: cursor, dur, rest: !!child(el, "rest") });
      cursor += dur;
    } else if (el.tagName === "backup") {
      cursor -= num(el, "duration");
    } else if (el.tagName === "forward") {
      cursor += num(el, "duration");
    }
  }
  return slots;
}

function partsOf(doc) {
  return [...doc.documentElement.children].filter((c) => c.tagName === "part");
}

function serialize(doc) {
  return new XMLSerializer().serializeToString(doc);
}

export function createScoreEditor({ toolbarEl, scoreEl, onChange, onPreview }) {
  let osmd = null;
  let doc = null;
  let flats = false;
  let map = new Map(); // SVG <g> of a rendered note -> {part, measure, onset}
  let sel = null; // {part, measure, onset}
  let undoStack = [];
  let redoStack = [];
  const lastMidi = {}; // part index -> last pitch used, for turning a rest back into a note
  let rendering = false;
  let dirty = false;

  // ---- toolbar ---------------------------------------------------------------------
  toolbarEl.classList.add("score-editor");
  toolbarEl.innerHTML = `
    <div class="se-row">
      <span class="se-hint">Click a note or rest in the score below to edit it. Arrow keys move it, Delete turns it into a rest.</span>
      <span class="se-info" hidden></span>
    </div>
    <div class="se-tools">
      <button type="button" class="se-btn" data-act="down" title="Semitone down (↓)">♭ −1</button>
      <button type="button" class="se-btn" data-act="up" title="Semitone up (↑)">♯ +1</button>
      <button type="button" class="se-btn" data-act="oct-down" title="Octave down (Shift+↓)">8vb</button>
      <button type="button" class="se-btn" data-act="oct-up" title="Octave up (Shift+↑)">8va</button>
      <label class="se-len">Length
        <select data-act="length">${VALID.slice().reverse().map((u) => `<option value="${u}">${LENGTH_LABEL[u]}</option>`).join("")}</select>
      </label>
      <button type="button" class="se-btn" data-act="rest" title="Make rest / make note (Delete)">Rest</button>
      <span class="se-sep"></span>
      <button type="button" class="se-btn" data-act="undo" title="Undo (Ctrl/⌘+Z)">Undo</button>
      <button type="button" class="se-btn" data-act="redo" title="Redo (Ctrl/⌘+Shift+Z)">Redo</button>
      <button type="button" class="se-btn" data-act="done" title="Deselect (Esc)">Done</button>
    </div>
    <div class="se-saved" hidden></div>`;
  const hintEl = toolbarEl.querySelector(".se-hint");
  const infoEl = toolbarEl.querySelector(".se-info");
  const savedEl = toolbarEl.querySelector(".se-saved");
  const lengthSel = toolbarEl.querySelector('select[data-act="length"]');
  const btn = (act) => toolbarEl.querySelector(`button[data-act="${act}"]`);
  toolbarEl.hidden = true;

  // ---- context for the selected slot -----------------------------------------------
  function contextFor(s) {
    if (!doc || !s) return null;
    const part = partsOf(doc)[s.part];
    if (!part) return null;
    const measure = childrenOf(part, "measure")[s.measure];
    if (!measure) return null;
    const slots = slotsOf(measure);
    const idx = slots.findIndex((x) => x.onset === s.onset);
    if (idx < 0) return null;
    return { part, measure, slots, idx, slot: slots[idx] };
  }

  function partName(partIdx) {
    const id = partsOf(doc)[partIdx]?.getAttribute("id");
    const sp = [...doc.getElementsByTagName("score-part")].find((e) => e.getAttribute("id") === id);
    return (sp && child(sp, "part-name")?.textContent) || `Part ${partIdx + 1}`;
  }

  function defaultMidi(partIdx) {
    if (lastMidi[partIdx] != null) return lastMidi[partIdx];
    const sign = partsOf(doc)[partIdx]?.querySelector("clef > sign")?.textContent;
    return sign === "F" ? 50 : sign === "C" ? 60 : 71;
  }

  // ---- note editing primitives -----------------------------------------------------
  function makeRest(units) {
    const [type, dot] = TYPE_BY_UNITS[units];
    const note = doc.createElement("note");
    note.appendChild(doc.createElement("rest"));
    const d = doc.createElement("duration");
    d.textContent = String(units);
    const t = doc.createElement("type");
    t.textContent = type;
    note.append(d, t);
    if (dot) note.appendChild(doc.createElement("dot"));
    return note;
  }

  function restsFor(units) {
    const out = [];
    let left = units;
    for (const v of VALID.slice().reverse()) {
      while (left >= v) {
        out.push(makeRest(v));
        left -= v;
      }
    }
    return out;
  }

  function setDuration(note, units) {
    const [type, dot] = TYPE_BY_UNITS[units];
    child(note, "duration").textContent = String(units);
    let t = child(note, "type");
    if (!t) {
      t = doc.createElement("type");
      child(note, "duration").after(t);
    }
    t.textContent = type;
    childrenOf(note, "dot").forEach((d) => d.remove());
    if (dot) t.after(doc.createElement("dot"));
  }

  function writePitch(note, midi) {
    const [step, alter] = (flats ? FLAT_NAMES : SHARP_NAMES)[((midi % 12) + 12) % 12];
    const p = doc.createElement("pitch");
    const s = doc.createElement("step");
    s.textContent = step;
    p.appendChild(s);
    if (alter) {
      const a = doc.createElement("alter");
      a.textContent = String(alter);
      p.appendChild(a);
    }
    const o = doc.createElement("octave");
    o.textContent = String(Math.floor(midi / 12) - 1);
    p.appendChild(o);
    (child(note, "pitch") || child(note, "rest")).replaceWith(p);
  }

  // Removes ties on a note and on the neighbouring note it was tied to, so no tie is left dangling.
  function clearTies(partEl, note) {
    const ties = childrenOf(note, "tie").map((t) => t.getAttribute("type"));
    if (ties.length) {
      const midi = midiOf(note);
      const all = [...partEl.getElementsByTagName("note")];
      const at = all.indexOf(note);
      const drop = (other, type) => {
        childrenOf(other, "tie").filter((t) => t.getAttribute("type") === type).forEach((t) => t.remove());
        const nt = child(other, "notations");
        if (nt) {
          childrenOf(nt, "tied").filter((t) => t.getAttribute("type") === type).forEach((t) => t.remove());
          if (!nt.children.length) nt.remove();
        }
      };
      if (ties.includes("stop")) {
        for (let i = at - 1; i >= 0; i -= 1) {
          if (midiOf(all[i]) === midi && childrenOf(all[i], "tie").some((t) => t.getAttribute("type") === "start")) {
            drop(all[i], "start");
            break;
          }
        }
      }
      if (ties.includes("start")) {
        for (let i = at + 1; i < all.length; i += 1) {
          if (midiOf(all[i]) === midi && childrenOf(all[i], "tie").some((t) => t.getAttribute("type") === "stop")) {
            drop(all[i], "stop");
            break;
          }
        }
      }
    }
    childrenOf(note, "tie").forEach((t) => t.remove());
    const nt = child(note, "notations");
    if (nt) {
      childrenOf(nt, "tied").forEach((t) => t.remove());
      if (!nt.children.length) nt.remove();
    }
  }

  // A "whole measure" rest has no type; replace it with ordinary rests so it can be edited.
  function expandMeasureRest(ctx) {
    const el = ctx.slot.els[0];
    const r = child(el, "rest");
    if (!r || !r.hasAttribute("measure")) return false;
    const rests = restsFor(ctx.slot.dur);
    el.replaceWith(...rests);
    return true;
  }

  // ---- edit operations (each returns true when the XML changed) --------------------
  function opPitch(ctx, semis) {
    if (ctx.slot.rest) return false;
    const midis = ctx.slot.els.map(midiOf);
    const shifted = midis.map((m) => m + semis);
    if (shifted.some((m) => m < MIN_MIDI || m > MAX_MIDI)) return false;
    ctx.slot.els.forEach((n, i) => {
      clearTies(ctx.part, n);
      writePitch(n, shifted[i]);
    });
    lastMidi[sel.part] = shifted[shifted.length - 1];
    onPreview?.(sel.part, shifted[shifted.length - 1]);
    return true;
  }

  function opLength(ctx, wanted) {
    if (!VALID.includes(wanted) || wanted === ctx.slot.dur) return false;
    let changed = expandMeasureRest(ctx);
    if (changed) ctx = contextFor(sel);
    const { slot, slots, idx } = ctx;
    const last = slot.els[slot.els.length - 1];
    if (!slot.rest) slot.els.forEach((n) => clearTies(ctx.part, n));

    if (wanted < slot.dur) {
      slot.els.forEach((n) => setDuration(n, wanted));
      last.after(...restsFor(slot.dur - wanted));
      return true;
    }

    const following = slots.slice(idx + 1);
    const available = following.reduce((a, s) => a + s.dur, 0);
    let target = wanted;
    if (target - slot.dur > available) {
      target = VALID.filter((v) => v <= slot.dur + available).pop();
      if (!target || target <= slot.dur) return changed;
    }
    let remain = target - slot.dur;
    for (const s of following) {
      if (remain <= 0) break;
      if (s.dur <= remain) {
        if (!s.rest) s.els.forEach((n) => clearTies(ctx.part, n));
        s.els.forEach((n) => n.remove());
        remain -= s.dur;
      } else {
        const left = s.dur - remain;
        if (s.rest) {
          s.els[0].replaceWith(...restsFor(left));
        } else {
          s.els.forEach((n) => clearTies(ctx.part, n));
          const keep = VALID.filter((v) => v <= left).pop();
          s.els.forEach((n) => setDuration(n, keep));
          if (left > keep) s.els[s.els.length - 1].after(...restsFor(left - keep));
        }
        remain = 0;
      }
    }
    slot.els.forEach((n) => setDuration(n, target));
    return true;
  }

  function opRest(ctx) {
    expandMeasureRest(ctx);
    ctx = contextFor(sel);
    const { slot } = ctx;
    if (slot.rest) {
      const midi = defaultMidi(sel.part);
      const note = slot.els[0];
      const p = doc.createElement("pitch");
      note.querySelector("rest").replaceWith(p);
      writePitch(note, midi); // writePitch replaces the empty <pitch> we just inserted
      onPreview?.(sel.part, midi);
      return true;
    }
    lastMidi[sel.part] = midiOf(slot.els[slot.els.length - 1]);
    slot.els.forEach((n, i) => {
      clearTies(ctx.part, n);
      if (i > 0) {
        n.remove();
        return;
      }
      child(n, "pitch").replaceWith(doc.createElement("rest"));
      childrenOf(n, "chord").forEach((c) => c.remove());
      childrenOf(n, "accidental").forEach((c) => c.remove());
    });
    return true;
  }

  // Neighbouring rests are merged into the fewest standard rests (e.g. an eighth + a dotted quarter rest
  // become one half rest). The selection moves to the merged rest's start if it was inside one.
  function mergeRests(measure) {
    const slots = slotsOf(measure);
    let i = 0;
    while (i < slots.length) {
      if (!slots[i].rest) {
        i += 1;
        continue;
      }
      let j = i;
      while (j + 1 < slots.length && slots[j + 1].rest) j += 1;
      if (j > i) {
        const run = slots.slice(i, j + 1);
        const total = run.reduce((a, x) => a + x.dur, 0);
        const merged = restsFor(total);
        if (merged.length < run.length) {
          if (sel && sel.onset >= run[0].onset && sel.onset < run[0].onset + total) sel.onset = run[0].onset;
          run[0].els[0].replaceWith(...merged);
          run.slice(1).forEach((x) => x.els[0].remove());
        }
      }
      i = j + 1;
    }
  }

  // ---- applying edits --------------------------------------------------------------
  function edit(mutator) {
    if (!doc || !sel) return;
    const ctx = contextFor(sel);
    if (!ctx) return;
    const before = serialize(doc);
    if (!mutator(ctx)) return;
    mergeRests(ctx.measure);
    undoStack.push(before);
    if (undoStack.length > 200) undoStack.shift();
    redoStack = [];
    afterChange();
  }

  function afterChange() {
    const xml = serialize(doc);
    onChange?.(xml);
    refreshToolbar();
    scheduleRender();
  }

  function undo() {
    if (!undoStack.length || !doc) return;
    redoStack.push(serialize(doc));
    doc = new DOMParser().parseFromString(undoStack.pop(), "application/xml");
    afterChange();
  }

  function redo() {
    if (!redoStack.length || !doc) return;
    undoStack.push(serialize(doc));
    doc = new DOMParser().parseFromString(redoStack.pop(), "application/xml");
    afterChange();
  }

  async function scheduleRender() {
    if (!osmd) return;
    if (rendering) {
      dirty = true;
      return;
    }
    rendering = true;
    try {
      do {
        dirty = false;
        const top = scoreEl.scrollTop;
        const left = scoreEl.scrollLeft;
        // eslint-disable-next-line no-await-in-loop
        await osmd.load(serialize(doc));
        osmd.render();
        scoreEl.scrollTop = top;
        scoreEl.scrollLeft = left;
        buildMap();
        highlight();
      } while (dirty);
    } catch (e) {
      // keep the edit; the score view just stays as it was
      console.warn("Score re-render failed", e);
    } finally {
      rendering = false;
    }
  }

  // ---- map rendered notes <-> XML positions ---------------------------------------
  function buildMap() {
    map = new Map();
    const sheet = osmd?.GraphicSheet;
    if (!sheet) return;
    sheet.MeasureList.forEach((row, mi) => {
      row.forEach((gm, si) => {
        if (!gm) return;
        (gm.staffEntries || []).forEach((se) => {
          const onset = Math.round(se.relInMeasureTimestamp.RealValue * 16);
          (se.graphicalVoiceEntries || []).forEach((gve) => {
            (gve.notes || []).forEach((gn) => {
              const g = gn.getSVGGElement ? gn.getSVGGElement() : document.getElementById(gn.getSVGId?.());
              if (g) map.set(g, { part: si, measure: mi, onset });
            });
          });
        });
      });
    });
  }

  function highlight() {
    scoreEl.querySelectorAll(".score-edit-selected").forEach((g) => g.classList.remove("score-edit-selected"));
    if (!sel) return;
    for (const [g, pos] of map) {
      if (pos.part === sel.part && pos.measure === sel.measure && pos.onset === sel.onset) {
        g.classList.add("score-edit-selected");
      }
    }
  }

  // OSMD re-draws the score by itself when the window is resized; then our map points at removed elements.
  function ensureMap() {
    const first = map.keys().next().value;
    if (!first || !first.isConnected) {
      buildMap();
      highlight();
    }
  }

  function hitTest(x, y) {
    ensureMap();
    let best = null;
    let bestArea = Infinity;
    const pad = 4;
    for (const [g, pos] of map) {
      const r = g.getBoundingClientRect();
      if (x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad) {
        const area = (r.width + 2 * pad) * (r.height + 2 * pad);
        if (area < bestArea) {
          best = pos;
          bestArea = area;
        }
      }
    }
    return best;
  }

  // ---- selection + toolbar state ---------------------------------------------------
  function select(pos) {
    sel = pos ? { ...pos } : null;
    const ctx = sel ? contextFor(sel) : null;
    if (sel && !ctx) sel = null;
    if (ctx && !ctx.slot.rest) lastMidi[sel.part] = midiOf(ctx.slot.els[ctx.slot.els.length - 1]);
    highlight();
    refreshToolbar();
    if (sel && ctx && !ctx.slot.rest) onPreview?.(sel.part, midiOf(ctx.slot.els[ctx.slot.els.length - 1]));
  }

  function refreshToolbar() {
    const ctx = sel ? contextFor(sel) : null;
    if (sel && !ctx) sel = null;
    const has = !!ctx;
    hintEl.hidden = has;
    infoEl.hidden = !has;
    toolbarEl.querySelectorAll("[data-act]").forEach((el) => {
      if (["undo", "redo"].includes(el.dataset.act)) return;
      el.disabled = !has;
    });
    btn("undo").disabled = !undoStack.length;
    btn("redo").disabled = !redoStack.length;
    if (!has) return;
    const { slot } = ctx;
    const names = slot.rest ? "Rest" : slot.els.map((n) => pitchName(midiOf(n), flats)).join(" + ");
    infoEl.textContent = `${partName(sel.part)} · bar ${sel.measure + 1} · ${names} · ${LENGTH_LABEL[slot.dur] || slot.dur + "/16"}`;
    btn("rest").textContent = slot.rest ? "Make note" : "Rest";
    ["down", "up", "oct-down", "oct-up"].forEach((a) => (btn(a).disabled = slot.rest));
    const wholeRest = slot.rest && child(slot.els[0], "rest")?.hasAttribute("measure");
    lengthSel.value = VALID.includes(slot.dur) ? String(slot.dur) : "";
    lengthSel.disabled = false;
    if (wholeRest && !VALID.includes(slot.dur)) lengthSel.value = "";
  }

  function flashSaved(text) {
    savedEl.textContent = text;
    savedEl.hidden = false;
  }

  function move(dir) {
    if (!sel || !doc) return;
    const part = partsOf(doc)[sel.part];
    const flat = [];
    childrenOf(part, "measure").forEach((m, mi) => slotsOf(m).forEach((s) => flat.push({ part: sel.part, measure: mi, onset: s.onset })));
    const at = flat.findIndex((s) => s.measure === sel.measure && s.onset === sel.onset);
    const next = flat[at + dir];
    if (next) select(next);
  }

  // ---- events ----------------------------------------------------------------------
  new MutationObserver(() => {
    if (doc && !rendering) ensureMap();
  }).observe(scoreEl, { childList: true });

  scoreEl.addEventListener("click", (e) => {
    if (!doc) return;
    select(hitTest(e.clientX, e.clientY));
  });

  toolbarEl.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-act]");
    if (!b || b.disabled) return;
    switch (b.dataset.act) {
      case "up": edit((c) => opPitch(c, 1)); break;
      case "down": edit((c) => opPitch(c, -1)); break;
      case "oct-up": edit((c) => opPitch(c, 12)); break;
      case "oct-down": edit((c) => opPitch(c, -12)); break;
      case "rest": edit((c) => opRest(c)); break;
      case "undo": undo(); break;
      case "redo": redo(); break;
      case "done": select(null); break;
      default: break;
    }
  });
  lengthSel.addEventListener("change", () => {
    const v = parseInt(lengthSel.value, 10);
    edit((c) => opLength(c, v));
    refreshToolbar();
  });

  document.addEventListener("keydown", (e) => {
    if (!doc || toolbarEl.hidden) return;
    const tag = (e.target.tagName || "").toLowerCase();
    if (["input", "textarea", "select"].includes(tag) || e.target.isContentEditable) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if (!sel) return;
    if (e.key === "ArrowUp") { e.preventDefault(); edit((c) => opPitch(c, e.shiftKey ? 12 : 1)); }
    else if (e.key === "ArrowDown") { e.preventDefault(); edit((c) => opPitch(c, e.shiftKey ? -12 : -1)); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); move(-1); }
    else if (e.key === "ArrowRight") { e.preventDefault(); move(1); }
    else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); edit((c) => opRest(c)); }
    else if (e.key === "Escape") select(null);
  });

  // ---- public API ------------------------------------------------------------------
  return {
    // Call after the full score has been rendered (again) from a freshly generated piece.
    attach(osmdInstance, xml) {
      osmd = osmdInstance;
      doc = new DOMParser().parseFromString(xml, "application/xml");
      flats = num(doc.documentElement.querySelector("key") || doc.documentElement, "fifths", 0) < 0;
      undoStack = [];
      redoStack = [];
      sel = null;
      toolbarEl.hidden = false;
      savedEl.hidden = true;
      buildMap();
      refreshToolbar();
    },
    detach() {
      doc = null;
      osmd = null;
      sel = null;
      toolbarEl.hidden = true;
    },
    flashSaved,
  };
}

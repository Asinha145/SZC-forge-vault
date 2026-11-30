/**
 * Data Link (spike) — BIMSens-style Excel/CSV <-> model link.
 *
 *   Sources:    one or more Excel/CSV files ("Load" replaces, "+ Add" appends).
 *               Rows of all files are listed in one grid; columns are merged by
 *               header name. Each row remembers its file + sheet row, so export
 *               always writes back into the file it came from.
 *   Link rule:  one column  ==  one model property (GlobalId attribute or any
 *               pset/property), across every loaded model. Exact match after
 *               trimming whitespace and CASE-SENSITIVE — IFC GlobalIds are
 *               case-sensitive base64, so a case-insensitive match (BIMSens'
 *               default) could pair wrong bars.
 *   3D -> Grid: selecting elements shows (and selects) only their rows.
 *   Grid -> 3D: click / Ctrl+click / Shift+click rows selects their elements.
 *   Editing:    double-click a cell = that row; Ctrl+double-click or
 *               "Apply to selected" = every selected row, same column.
 *               The link column is read-only; so is a cell whose file has no
 *               such column. Number cells stay numbers.
 *   Export:     per source file, the ORIGINAL workbook with only the edited
 *               cells rewritten, plus a "Changes" sheet (Excel row, link key,
 *               column, old, new). Excel only — the IFC is never modified.
 *
 * Edits live in memory until exported (a page close with unsaved edits warns).
 * Self-contained: builds its own DOM and CSS; main.js only constructs it.
 */
import * as XLSX from "../../lib/xlsx.mjs";

const ROW_H = 22;          // px, fixed so the grid can be virtualised
const COL_W = 150;
const NUM_W = 76;
const GID = "__GlobalId__"; // model-key value meaning the IFC GlobalId attribute
const SEP = "\u0001";       // pset/prop separator inside <option> values
const MAX_SUGGESTIONS = 200;

const esc = (v) => String(v).replace(/[&<>"']/g, (ch) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
const norm = (v) => (v === null || v === undefined ? "" : String(v).trim());

export class DataLinkPanel {
  #fromGrid = false;   // true while the grid itself is pushing a 3D selection
  #renderQueued = false;

  constructor(state, toast) {
    this.state = state;
    this.toast = toast;
    this.sources = [];     // [{ fileName, workbook, sheetName, origin, localCol: Map<unionCol, localCol>, rowCount }]
    this.data = null;      // { headers: string[], rows: any[][], rowSrc: [srcIndex, localRow][] }
    this.keyCol = -1;
    this.modelKey = GID;
    this.rowEls = null;    // rowIndex -> expressID[] | undefined   (null = not linked)
    this.elRows = new Map(); // expressID -> rowIndex[]
    this.stats = null;
    this.view = [];        // row indices currently listed in the grid
    this.selRows = new Set();
    this.anchor = null;    // row index for Shift+click ranges
    this.edits = new Map(); // rowIndex -> Map<colIndex, originalValue>
    this.exportedAt = 0;   // edit counter value at last export (dirty tracking)
    this.editCounter = 0;

    this.#buildDom();
    this.#wire();
  }

  // ---------- DOM ----------

  #buildDom() {
    const style = document.createElement("style");
    style.textContent = CSS;
    document.head.appendChild(style);

    const btn = document.createElement("button");
    btn.className = "btn";
    btn.id = "btn-datalink";
    btn.textContent = "Data Link";
    btn.title = "Link Excel/CSV files to the model (BIMSens-style): select, edit, export Excel";
    document.getElementById("tb-file").appendChild(btn);

    const panel = document.createElement("section");
    panel.id = "dl-panel";
    panel.hidden = true;
    panel.innerHTML = `
      <div class="dl-bar">
        <label class="btn" for="dl-file" title="Load Excel/CSV file(s) — replaces the current data">Load Excel/CSV…</label>
        <input type="file" id="dl-file" accept=".xlsx,.xlsm,.xls,.xlsb,.csv" multiple hidden>
        <label class="btn" for="dl-file-add" title="Add more Excel/CSV file(s) to the current data">+ Add</label>
        <input type="file" id="dl-file-add" accept=".xlsx,.xlsm,.xls,.xlsb,.csv" multiple hidden>
        <span id="dl-filename" class="dl-dim">No data loaded</span>
        <select id="dl-sheet" hidden title="Worksheet (single file only)"></select>
        <span class="tb-label">Link</span>
        <select id="dl-keycol" title="Column used to match"></select>
        <span class="dl-dim">=</span>
        <select id="dl-modelkey" title="Model property it must equal"></select>
        <button class="btn" id="dl-link">Link</button>
        <span id="dl-stats" class="dl-dim"></span>
      </div>
      <div class="dl-bar">
        <label class="dl-check"><input type="checkbox" id="dl-sync3d" checked> 3D → Grid</label>
        <label class="dl-check"><input type="checkbox" id="dl-syncgrid" checked> Grid → 3D</label>
        <button class="btn" id="dl-showall" title="List every row again (keeps the selection)">Show all rows</button>
        <span class="tb-label">Edit</span>
        <select id="dl-editcol" title="Column to edit"></select>
        <input id="dl-editval" list="dl-vals" placeholder="New value (blank = clear)">
        <datalist id="dl-vals"></datalist>
        <button class="btn" id="dl-apply">Apply to selected</button>
        <span id="dl-selinfo" class="dl-dim"></span>
        <span class="dl-right">
          <span id="dl-changes" class="dl-dim"></span>
          <button class="btn btn-primary" id="dl-export" disabled title="Download each source file with the edits applied">Export Excel</button>
        </span>
      </div>
      <div id="dl-grid" tabindex="0"><div id="dl-head"></div><div id="dl-rows"></div></div>`;
    document.getElementById("statusbar").before(panel);

    const $ = (id) => document.getElementById(id);
    this.el = {
      btn, panel, file: $("dl-file"), fileAdd: $("dl-file-add"), filename: $("dl-filename"), sheet: $("dl-sheet"),
      keyCol: $("dl-keycol"), modelKey: $("dl-modelkey"), link: $("dl-link"), stats: $("dl-stats"),
      sync3d: $("dl-sync3d"), syncGrid: $("dl-syncgrid"), showAll: $("dl-showall"),
      editCol: $("dl-editcol"), editVal: $("dl-editval"), vals: $("dl-vals"), apply: $("dl-apply"),
      selInfo: $("dl-selinfo"), changes: $("dl-changes"), exportBtn: $("dl-export"),
      grid: $("dl-grid"), head: $("dl-head"), rows: $("dl-rows"),
    };
  }

  #wire() {
    const { el, state } = this;
    el.btn.addEventListener("click", () => {
      el.panel.hidden = !el.panel.hidden;
      el.btn.classList.toggle("active", !el.panel.hidden);
      this.#queueRender();
    });
    el.file.addEventListener("change", async (e) => {
      const files = [...e.target.files];
      e.target.value = "";
      if (files.length) await this.loadFiles(files, { add: false });
    });
    el.fileAdd.addEventListener("change", async (e) => {
      const files = [...e.target.files];
      e.target.value = "";
      if (files.length) await this.loadFiles(files, { add: true });
    });
    el.sheet.addEventListener("change", () => {
      const src = this.sources[0];
      if (!src) return;
      if (this.#dirty() && !confirm("Switch sheet? Unexported edits will be lost.")) {
        el.sheet.value = src.sheetName;
        return;
      }
      try {
        const parsed = parseSheet(src.workbook, el.sheet.value); // parse first: a failure keeps current data
        this.#reset();
        this.#ingest({ ...src, ...parsed });
        this.#afterData();
      } catch (err) {
        el.sheet.value = src.sheetName;
        alert(err.message);
      }
    });
    el.link.addEventListener("click", () => {
      this.keyCol = Number(el.keyCol.value);
      this.modelKey = el.modelKey.value;
      this.link();
    });
    el.sync3d.addEventListener("change", () => { if (el.sync3d.checked) this.#onModelSelection(); });
    el.showAll.addEventListener("click", () => this.#setView(this.#allRows()));
    el.editCol.addEventListener("change", () => this.#refreshSuggestions());
    el.apply.addEventListener("click", () => {
      if (!this.selRows.size) { this.toast("Select one or more rows first.", { warn: true }); return; }
      this.setValue([...this.selRows], Number(el.editCol.value), el.editVal.value);
    });
    el.exportBtn.addEventListener("click", () => this.exportExcel());

    el.grid.addEventListener("scroll", () => this.#queueRender());
    new ResizeObserver(() => this.#queueRender()).observe(el.grid);
    el.rows.addEventListener("click", (e) => this.#onRowClick(e));
    el.rows.addEventListener("dblclick", (e) => this.#onCellDblClick(e));

    state.addEventListener("selection-changed", () => this.#onModelSelection());
    state.addEventListener("model-loaded", () => { this.#fillModelKeys(); if (this.data) this.link(); });
    state.addEventListener("model-cleared", () => { this.rowEls = null; this.elRows = new Map(); this.#showStats(); });

    window.addEventListener("beforeunload", (e) => {
      if (this.#dirty()) { e.preventDefault(); e.returnValue = ""; }
    });
  }

  /** True when there are edits made since the last export. */
  #dirty() { return this.edits.size > 0 && this.editCounter !== this.exportedAt; }

  // ---------- data loading ----------

  /** Reads files; add=false replaces all data, add=true appends (edits are kept). */
  async loadFiles(files, { add }) {
    const parsed = [];
    for (const file of files) {
      try {
        const workbook = /\.csv$/i.test(file.name)
          // CSV as text with raw:true — no guessing that "1E5" or "0012" are numbers
          ? XLSX.read(await file.text(), { type: "string", raw: true })
          // cellNF: keep number formats (dates etc.) — without it SheetJS writes every cell back as "General"
          : XLSX.read(new Uint8Array(await file.arrayBuffer()), { type: "array", cellNF: true });
        parsed.push({ fileName: file.name, workbook, ...parseSheet(workbook, workbook.SheetNames[0]) });
      } catch (err) {
        console.error("Data Link: failed to read", file.name, err);
        alert(`Could not read ${file.name}:\n${err.message ?? err}`);
      }
    }
    if (!parsed.length) return;
    if (!add || !this.data) {
      if (this.#dirty() && !confirm("Replace the loaded data? Unexported edits will be lost.")) return;
      this.#reset();
    }
    for (const p of parsed) this.#ingest(p);
    this.#afterData();
  }

  #reset() {
    this.sources = [];
    this.data = { headers: [], rows: [], rowSrc: [] };
    this.edits = new Map();
    this.editCounter = this.exportedAt = 0;
    this.selRows = new Set();
    this.anchor = null;
    this.keyCol = -1;
  }

  /** Appends one parsed sheet; columns merge by header name (new names append). */
  #ingest({ fileName, workbook, sheetName, headers, rows, origin }) {
    const d = this.data;
    const localCol = new Map(); // union col -> this file's col
    headers.forEach((h, i) => {
      let u = d.headers.indexOf(h);
      if (u < 0) { u = d.headers.length; d.headers.push(h); }
      if (!localCol.has(u)) localCol.set(u, i); // duplicate header in one file: first wins
    });
    for (const row of d.rows) while (row.length < d.headers.length) row.push("");
    const s = this.sources.length;
    rows.forEach((local, lr) => {
      const row = new Array(d.headers.length).fill("");
      for (const [u, i] of localCol) row[u] = local[i] ?? "";
      d.rows.push(row);
      d.rowSrc.push([s, lr]);
    });
    this.sources.push({ fileName, workbook, sheetName, origin, localCol, rowCount: rows.length });
  }

  #afterData() {
    const { headers, rows } = this.data;
    if (this.keyCol < 0 || this.keyCol >= headers.length) {
      const gid = headers.findIndex((h) => h.toLowerCase() === "globalid");
      this.keyCol = gid >= 0 ? gid : 0;
      this.modelKey = GID;
    }
    const multi = this.sources.length > 1;
    this.el.filename.textContent = multi
      ? `${this.sources.length} files — ${rows.length.toLocaleString()} rows × ${headers.length} columns`
      : `${this.sources[0].fileName} — ${rows.length.toLocaleString()} rows × ${headers.length} columns`;
    this.el.filename.title = this.sources.map((s, i) => `${i + 1}: ${s.fileName} (${s.rowCount.toLocaleString()} rows)`).join("\n");
    const wb = this.sources[0].workbook;
    this.el.sheet.hidden = multi || wb.SheetNames.length < 2;
    this.el.sheet.innerHTML = wb.SheetNames.map((n) => `<option>${esc(n)}</option>`).join("");
    this.el.sheet.value = this.sources[0].sheetName;
    this.el.keyCol.innerHTML = headers.map((h, i) => `<option value="${i}">${esc(h)}</option>`).join("");
    this.el.keyCol.value = String(this.keyCol);
    this.#fillModelKeys();
    this.el.exportBtn.disabled = false;
    if (this.state.hasModel) this.link();
    else { this.rowEls = null; this.stats = null; this.#afterLink(); }
  }

  #fillModelKeys() {
    const opts = [`<option value="${GID}">GlobalId (IFC attribute)</option>`];
    for (const [pset, props] of [...this.state.filterIndex].sort((a, b) => a[0].localeCompare(b[0]))) {
      for (const prop of [...props.keys()].sort()) {
        opts.push(`<option value="${esc(pset + SEP + prop)}">${esc(pset)} › ${esc(prop)}</option>`);
      }
    }
    this.el.modelKey.innerHTML = opts.join("");
    this.el.modelKey.value = this.modelKey;
    if (this.el.modelKey.value !== this.modelKey) { this.modelKey = GID; this.el.modelKey.value = GID; }
  }

  // ---------- linking ----------

  link() {
    if (!this.data) return;
    const { state } = this;
    const keyMap = new Map(); // value string -> expressID[]
    if (this.modelKey === GID) {
      for (const [id, el] of state.elements) {
        if (!el.globalId) continue;
        const list = keyMap.get(el.globalId);
        if (list) list.push(id); else keyMap.set(el.globalId, [id]); // same GlobalId in 2 models -> both
      }
    } else {
      const [pset, prop] = this.modelKey.split(SEP);
      for (const [value, ids] of state.filterIndex.get(pset)?.get(prop) ?? []) {
        const k = value.trim(); // trimmed on both sides, like the spreadsheet key
        if (!k || value === "(empty)") continue;
        const list = keyMap.get(k);
        if (list) list.push(...ids); else keyMap.set(k, [...ids]);
      }
    }

    const { rows } = this.data;
    const rowEls = new Array(rows.length);
    const elRows = new Map();
    const keyCount = new Map();
    let matched = 0, blank = 0;
    for (let r = 0; r < rows.length; r++) {
      const k = norm(rows[r][this.keyCol]);
      if (!k) { blank++; continue; }
      keyCount.set(k, (keyCount.get(k) ?? 0) + 1);
      const ids = keyMap.get(k);
      if (!ids) continue;
      matched++;
      rowEls[r] = ids;
      for (const id of ids) {
        let list = elRows.get(id);
        if (!list) elRows.set(id, list = []);
        list.push(r);
      }
    }
    let dupRows = 0;
    for (const n of keyCount.values()) if (n > 1) dupRows += n;
    let keysOnManyElements = 0;
    for (const ids of keyMap.values()) if (ids.length > 1) keysOnManyElements++;

    this.rowEls = rowEls;
    this.elRows = elRows;
    this.stats = {
      rows: rows.length, matched, unmatched: rows.length - matched - blank, blank, dupRows,
      elementsLinked: elRows.size, elements: state.elements.size,
      elementsMultiRow: [...elRows.values()].filter((l) => l.length > 1).length,
      keysOnManyElements,
    };
    this.#afterLink();
  }

  #afterLink() {
    const { headers } = this.data;
    this.order = [this.keyCol, ...headers.keys()].filter((c, i, a) => a.indexOf(c) === i);
    const prevEditCol = this.el.editCol.value;
    this.el.editCol.innerHTML = headers
      .map((h, i) => (i === this.keyCol ? "" : `<option value="${i}">${esc(h)}</option>`)).join("");
    this.el.editCol.value = prevEditCol; // keep the user's choice across relinks
    if (!this.el.editCol.value) this.el.editCol.selectedIndex = 0;
    this.#refreshSuggestions();
    this.#renderHead();
    this.#showStats();
    this.view = this.#allRows();
    this.#onModelSelection();
    this.#setView(this.view);
  }

  #showStats() {
    const s = this.stats;
    if (!this.data) { this.el.stats.textContent = ""; return; }
    if (!this.rowEls || !s) { this.el.stats.textContent = "Not linked — load a model, then Link"; return; }
    const parts = [
      `${s.matched.toLocaleString()}/${s.rows.toLocaleString()} rows matched`,
      `${s.elementsLinked.toLocaleString()}/${s.elements.toLocaleString()} elements linked`,
    ];
    if (s.unmatched) parts.push(`${s.unmatched.toLocaleString()} rows not in model`);
    if (s.blank) parts.push(`${s.blank.toLocaleString()} blank keys`);
    if (s.dupRows) parts.push(`${s.dupRows.toLocaleString()} rows share a key`);
    if (s.keysOnManyElements) parts.push(`${s.keysOnManyElements.toLocaleString()} keys hit >1 element`);
    this.el.stats.textContent = parts.join(" · ");
    this.el.stats.classList.toggle("dl-warn", s.matched < s.rows || s.elementsLinked < s.elements ||
      s.dupRows > 0 || s.keysOnManyElements > 0);
  }

  // ---------- selection sync ----------

  #onModelSelection() {
    if (this.#fromGrid || !this.rowEls || !this.el.sync3d.checked) { this.#updateSelInfo(); return; }
    const sel = this.state.selection;
    if (!sel.size) {
      this.selRows = new Set();
      this.#setView(this.#allRows());
      return;
    }
    const rows = new Set();
    for (const id of sel) for (const r of this.elRows.get(id) ?? []) rows.add(r);
    this.selRows = rows;
    this.anchor = null;
    this.#setView([...rows].sort((a, b) => a - b));
  }

  #pushSelectionTo3D() {
    this.#updateSelInfo();
    if (!this.rowEls || !this.el.syncGrid.checked) return;
    const ids = new Set();
    for (const r of this.selRows) for (const id of this.rowEls[r] ?? []) ids.add(id);
    this.#fromGrid = true;
    try { this.state.setSelection([...ids]); } finally { this.#fromGrid = false; }
    this.#updateSelInfo();
  }

  #onRowClick(e) {
    const rowEl = e.target.closest(".dl-row");
    if (!rowEl || e.target.tagName === "INPUT") return;
    const r = Number(rowEl.dataset.r);
    if (e.shiftKey && this.anchor !== null) {
      const a = this.view.indexOf(this.anchor), b = this.view.indexOf(r);
      if (!e.ctrlKey) this.selRows = new Set();
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) this.selRows.add(this.view[i]);
    } else if (e.ctrlKey) {
      if (this.selRows.has(r)) this.selRows.delete(r); else this.selRows.add(r);
      this.anchor = r;
    } else {
      this.selRows = new Set([r]);
      this.anchor = r;
    }
    this.#pushSelectionTo3D();
    // repaint highlight in place — a full re-render here would replace the
    // cell under the pointer between the two clicks of a double-click
    for (const rowNode of this.el.rows.children) {
      rowNode.classList.toggle("dl-sel", this.selRows.has(Number(rowNode.dataset.r)));
    }
  }

  #updateSelInfo() {
    this.el.selInfo.textContent = this.data
      ? `${this.selRows.size.toLocaleString()} rows selected · ${this.state.selection.size.toLocaleString()} elements`
      : "";
  }

  // ---------- editing ----------

  /** True when row r's own file has column c (merged columns may be absent). */
  #hasCol(r, c) {
    return this.sources[this.data.rowSrc[r][0]].localCol.has(c);
  }

  /** Sets column `c` to `text` on every row in `rowList`. Returns cells changed. */
  setValue(rowList, c, text) {
    if (!this.data || c === this.keyCol || !(c >= 0)) return 0;
    let changed = 0, skipped = 0;
    for (const r of rowList) {
      if (!this.#hasCol(r, c)) { skipped++; continue; }
      const row = this.data.rows[r];
      let rowEdits = this.edits.get(r);
      const original = rowEdits?.has(c) ? rowEdits.get(c) : row[c];
      const value = coerce(text, original);
      if (value === row[c]) continue;
      row[c] = value;
      changed++;
      if (value === original) {             // edited back to the original value
        rowEdits.delete(c);
        if (!rowEdits.size) this.edits.delete(r);
      } else {
        if (!rowEdits) this.edits.set(r, rowEdits = new Map());
        if (!rowEdits.has(c)) rowEdits.set(c, original);
      }
    }
    if (changed) {
      this.editCounter++;
      this.#refreshSuggestions();
      this.#queueRender();
    }
    this.#updateChanges();
    const name = this.data.headers[c];
    this.toast(`${changed} cell${changed === 1 ? "" : "s"} updated in “${name}”` +
      (skipped ? ` — ${skipped} row${skipped === 1 ? "" : "s"} skipped (their file has no “${name}” column)` : ""),
      { warn: skipped > 0 });
    return changed;
  }

  get changedCells() {
    let n = 0;
    for (const m of this.edits.values()) n += m.size;
    return n;
  }

  #updateChanges() {
    const n = this.changedCells;
    this.el.changes.textContent = n ? `${n.toLocaleString()} unsaved change${n === 1 ? "" : "s"}` : "";
  }

  #onCellDblClick(e) {
    const cell = e.target.closest(".dl-cell");
    if (!cell || cell.dataset.c === undefined) return;
    const r = Number(cell.closest(".dl-row").dataset.r);
    const c = Number(cell.dataset.c);
    if (c === this.keyCol) { this.toast("The link column is read-only.", { warn: true }); return; }
    if (!this.#hasCol(r, c)) { this.toast("This row's file has no such column.", { warn: true }); return; }
    const multi = e.ctrlKey && this.selRows.has(r) && this.selRows.size > 1;
    const targets = multi ? [...this.selRows] : [r];

    const input = document.createElement("input");
    input.className = "dl-inline";
    input.value = norm(this.data.rows[r][c]);
    input.title = multi ? `Applies to ${targets.length} selected rows` : "Enter = save, Esc = cancel";
    cell.textContent = "";
    cell.appendChild(input);
    input.focus();
    input.select();
    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      if (commit) this.setValue(targets, c, input.value);
      this.#queueRender();
    };
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") finish(true);
      else if (ev.key === "Escape") finish(false);
      ev.stopPropagation();
    });
    input.addEventListener("blur", () => finish(true));
  }

  #refreshSuggestions() {
    const c = Number(this.el.editCol.value);
    if (!this.data || !(c >= 0)) { this.el.vals.innerHTML = ""; return; }
    const seen = new Set();
    for (const row of this.data.rows) {
      const v = norm(row[c]);
      if (v) seen.add(v);
      if (seen.size >= MAX_SUGGESTIONS) break;
    }
    this.el.vals.innerHTML = [...seen].sort().map((v) => `<option value="${esc(v)}">`).join("");
  }

  // ---------- export ----------

  /**
   * Per source file: writes its edited cells into its original workbook, adds
   * a Changes sheet and downloads <file>_edited.xlsx. With several files, only
   * files that have edits are downloaded (one download each).
   */
  exportExcel() {
    if (!this.data) return [];
    const { headers, rows, rowSrc } = this.data;
    const bySource = this.sources.map(() => []);
    for (const [r, cols] of this.edits) bySource[rowSrc[r][0]].push([r, cols]);
    const multi = this.sources.length > 1;
    const results = [];

    this.sources.forEach((src, s) => {
      const edits = bySource[s].sort((a, b) => a[0] - b[0]);
      if (multi && !edits.length) return;
      // shallow copy: the loaded workbook stays pristine, so an export after a
      // revert can't keep a stale value from an earlier export
      const ws = { ...src.workbook.Sheets[src.sheetName] };
      const keyLocal = src.localCol.get(this.keyCol);
      const log = [["Excel row", `Link key (${headers[this.keyCol]})`, "Column", "Old value", "New value"]];
      for (const [r, cols] of edits) {
        const lr = rowSrc[r][1];
        for (const [c, oldValue] of cols) {
          const lc = src.localCol.get(c);
          const addr = XLSX.utils.encode_cell({ r: src.origin.r + 1 + lr, c: src.origin.c + lc });
          const v = rows[r][c];
          if (v === "" || v === null || v === undefined) delete ws[addr];
          else {
            // keep the cell's own format (z, e.g. dates); drop formula + cached text
            const cellObj = { ...ws[addr], t: typeof v === "number" ? "n" : "s", v };
            delete cellObj.f;
            delete cellObj.w;
            ws[addr] = cellObj;
          }
          log.push([src.origin.r + 2 + lr, keyLocal === undefined ? "" : norm(rows[r][this.keyCol]), headers[c], oldValue ?? "", v ?? ""]);
        }
      }
      const range = XLSX.utils.decode_range(ws["!ref"] ?? "A1");
      range.e.r = Math.max(range.e.r, src.origin.r + src.rowCount);
      ws["!ref"] = XLSX.utils.encode_range(range);

      let logName = "Changes", n = 2;
      while (src.workbook.SheetNames.includes(logName)) logName = `Changes (${n++})`;
      const out = { ...src.workbook, SheetNames: [...src.workbook.SheetNames, logName],
        Sheets: { ...src.workbook.Sheets, [src.sheetName]: ws, [logName]: XLSX.utils.aoa_to_sheet(log) } };
      const name = src.fileName.replace(/\.(xlsx|xlsm|xls|xlsb|csv)$/i, "") + "_edited.xlsx";
      XLSX.writeFile(out, name, { bookType: "xlsx" });
      results.push({ name, changes: log.length - 1 });
    });

    this.exportedAt = this.editCounter;
    this.toast(results.length
      ? `Exported ${results.map((x) => `${x.name} (${x.changes})`).join(", ")}`
      : "Nothing to export — no file has edits.", { warn: !results.length });
    return results;
  }

  // ---------- grid rendering (virtualised) ----------

  #allRows() { return this.data ? [...this.data.rows.keys()] : []; }

  #setView(view) {
    this.view = view;
    this.el.grid.scrollTop = 0;
    this.#updateSelInfo();
    this.#queueRender();
  }

  #renderHead() {
    const { headers } = this.data;
    const width = NUM_W + this.order.length * COL_W;
    this.el.head.style.width = this.el.rows.style.width = `${width}px`;
    this.el.head.innerHTML = `<div class="dl-cell dl-num" title="File number : Excel row">#</div>` + this.order.map((c) =>
      `<div class="dl-cell${c === this.keyCol ? " dl-key" : ""}" title="${esc(headers[c])}">${esc(headers[c])}${c === this.keyCol ? " 🔗" : ""}</div>`).join("");
  }

  #queueRender() {
    if (this.#renderQueued) return;
    this.#renderQueued = true;
    requestAnimationFrame(() => { this.#renderQueued = false; this.#render(); });
  }

  #render() {
    const { grid, rows: rowsEl } = this.el;
    if (this.el.panel.hidden || !this.data || !this.order) return;
    rowsEl.style.height = `${this.view.length * ROW_H}px`;
    const top = Math.max(0, grid.scrollTop - ROW_H);
    const first = Math.max(0, Math.floor(top / ROW_H) - 5);
    const last = Math.min(this.view.length, first + Math.ceil(grid.clientHeight / ROW_H) + 10);
    const { rows, rowSrc } = this.data;
    const multi = this.sources.length > 1;
    let html = "";
    for (let i = first; i < last; i++) {
      const r = this.view[i];
      const [s, lr] = rowSrc[r];
      const src = this.sources[s];
      const rowEdits = this.edits.get(r);
      const cls = ["dl-row"];
      if (this.selRows.has(r)) cls.push("dl-sel");
      if (this.rowEls && !this.rowEls[r]) cls.push("dl-unmatched");
      const excelRow = src.origin.r + 2 + lr;
      html += `<div class="${cls.join(" ")}" data-r="${r}" style="top:${i * ROW_H}px">` +
        `<div class="dl-cell dl-num" title="${esc(src.fileName)} — row ${excelRow}">${multi ? `${s + 1}:` : ""}${excelRow}</div>`;
      for (const c of this.order) {
        const v = rows[r][c];
        const edited = rowEdits?.has(c);
        const absent = !src.localCol.has(c);
        html += `<div class="dl-cell${c === this.keyCol ? " dl-key" : ""}${edited ? " dl-edited" : ""}${absent ? " dl-absent" : ""}" data-c="${c}"` +
          `${edited ? ` title="was: ${esc(rowEdits.get(c) ?? "")}"` : ""}>${esc(v ?? "")}</div>`;
      }
      html += "</div>";
    }
    rowsEl.innerHTML = html;
    this.#updateChanges();
  }
}

/** Parses one worksheet; throws a clear error instead of returning nothing. */
function parseSheet(workbook, sheetName) {
  const ws = workbook.Sheets[sheetName];
  if (!ws) {
    // SheetJS returns NO sheet (and no error) when the worksheet XML is too big
    // for one JS string (~0.5 GB uncompressed) — say so instead of failing silently
    throw new Error(`Worksheet “${sheetName}” could not be parsed. The file is probably too large for the browser ` +
      "(worksheet XML over ~0.5 GB uncompressed, roughly 3M+ cells). Use a per-assembly file or fewer columns.");
  }
  const origin = ws["!ref"] ? XLSX.utils.decode_range(ws["!ref"]).s : { r: 0, c: 0 };
  const aoa = rawRows(ws);
  const headers = (aoa[0] ?? []).map((h, i) => norm(h) || `Column ${i + 1}`);
  return { sheetName, headers, rows: aoa.slice(1), origin };
}

/**
 * Every row of the sheet's range (blank rows kept, so indices stay aligned
 * with sheet rows for in-place export), as raw cell values. Not
 * sheet_to_json: with cellNF it turns date-formatted numbers into Date
 * objects, which an edit would then write back as text.
 */
function rawRows(ws) {
  if (!ws["!ref"]) return [];
  const range = XLSX.utils.decode_range(ws["!ref"]);
  const cols = [];
  for (let c = range.s.c; c <= range.e.c; c++) cols.push(XLSX.utils.encode_col(c));
  const out = [];
  for (let r = range.s.r; r <= range.e.r; r++) {
    const rowRef = XLSX.utils.encode_row(r);
    const row = new Array(cols.length);
    for (let i = 0; i < cols.length; i++) row[i] = ws[cols[i] + rowRef]?.v ?? "";
    out.push(row);
  }
  return out;
}

/** Keeps the original cell's type: a number cell stays a number when the text is numeric. */
function coerce(text, original) {
  const t = String(text ?? "");
  if (t.trim() === "") return "";
  // plain decimal only — Number() would also accept "0x1A", "0b11", "Infinity"
  if (typeof original === "number" && /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t.trim())) return Number(t);
  return t;
}

const CSS = `
#dl-panel { flex: 0 0 340px; display: flex; flex-direction: column; background: var(--bg-panel);
  border-top: 1px solid var(--border); min-height: 0; }
#dl-panel[hidden] { display: none; }
.dl-bar { display: flex; align-items: center; gap: 6px; padding: 5px 8px; flex-wrap: wrap;
  border-bottom: 1px solid var(--border); font-size: 12px; }
.dl-bar select { width: auto; max-width: 260px; }
#dl-editval { background: var(--bg-panel-2); color: var(--text);
  border: 1px solid var(--border); border-radius: 4px; padding: 4px 6px; font: inherit; width: 200px; }
.dl-dim { color: var(--text-dim); }
.dl-warn { color: #e6a23c; }
.dl-check { display: inline-flex; gap: 4px; align-items: center; }
.dl-right { margin-left: auto; display: inline-flex; gap: 8px; align-items: center; }
#dl-grid { flex: 1 1 auto; overflow: auto; position: relative; font-size: 12px; outline: none; }
#dl-head { position: sticky; top: 0; z-index: 3; display: flex; background: var(--bg-panel-2);
  border-bottom: 1px solid var(--border); font-weight: 600; }
#dl-rows { position: relative; }
.dl-row { position: absolute; left: 0; right: 0; height: ${ROW_H}px; display: flex; cursor: default; }
.dl-row:hover { background: rgba(255,255,255,0.04); }
.dl-row.dl-sel { background: var(--accent-dim); }
.dl-row.dl-unmatched .dl-cell { color: var(--text-dim); font-style: italic; }
.dl-cell { flex: 0 0 ${COL_W}px; width: ${COL_W}px; height: ${ROW_H}px; line-height: ${ROW_H}px; padding: 0 6px;
  overflow: hidden; white-space: nowrap; text-overflow: ellipsis; border-right: 1px solid var(--border);
  box-sizing: border-box; user-select: none; }
.dl-num { flex-basis: ${NUM_W}px; width: ${NUM_W}px; position: sticky; left: 0; z-index: 2;
  background: var(--bg-panel-2); color: var(--text-dim); text-align: right; }
.dl-key { position: sticky; left: ${NUM_W}px; z-index: 2; background: var(--bg-panel-2); }
.dl-row.dl-sel .dl-num, .dl-row.dl-sel .dl-key { background: var(--accent-dim); }
.dl-edited { background: rgba(230,162,60,0.28); }
.dl-absent { background: repeating-linear-gradient(45deg, transparent 0 4px, rgba(255,255,255,0.04) 4px 8px); }
.dl-inline { width: 100%; height: ${ROW_H - 2}px; box-sizing: border-box; font: inherit;
  background: #111; color: #fff; border: 1px solid var(--accent); }
`;

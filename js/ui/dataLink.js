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
 *   Filter/sort: Excel-style ▾ on every column header — sort A→Z / Z→A
 *               (numbers numerically, blanks last), value checklist with
 *               search. Filters stack on top of the 3D -> Grid rows. As in
 *               Excel, bulk edits only touch selected rows that are SHOWN.
 *   Add column: "+ Column" appends an empty editable column; on export it is
 *               written as a real header after each file's last column.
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
const MAX_FILTER_ITEMS = 1000; // checklist rows rendered at once; search narrows the rest
const PLAIN_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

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
    this.baseView = [];    // rows before column filters/sort (all rows, or the 3D selection's rows)
    this.view = [];        // row indices currently listed in the grid (baseView -> filters -> sort)
    this.filters = new Map(); // colIndex -> Set<normalised value> allowed
    this.sort = null;      // { c, dir: 1 | -1 }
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
        <button class="btn" id="dl-addcol" disabled title="Add an empty column (written into each file on export)">+ Column</button>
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
        <button class="btn" id="dl-showall" title="List every row again (keeps the selection and column filters)">Show all rows</button>
        <button class="btn" id="dl-selshown" title="Select every row currently shown (Ctrl+A in the grid)">Select all shown</button>
        <button class="btn" id="dl-clearfilters" hidden title="Remove every column filter and the sort">Clear filters</button>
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

    const fpop = document.createElement("div"); // column filter/sort popup (position: fixed)
    fpop.id = "dl-fpop";
    fpop.hidden = true;
    document.body.appendChild(fpop);

    const $ = (id) => document.getElementById(id);
    this.el = {
      btn, panel, file: $("dl-file"), fileAdd: $("dl-file-add"), filename: $("dl-filename"), sheet: $("dl-sheet"),
      keyCol: $("dl-keycol"), modelKey: $("dl-modelkey"), link: $("dl-link"), stats: $("dl-stats"),
      sync3d: $("dl-sync3d"), syncGrid: $("dl-syncgrid"), showAll: $("dl-showall"),
      editCol: $("dl-editcol"), editVal: $("dl-editval"), vals: $("dl-vals"), apply: $("dl-apply"),
      selInfo: $("dl-selinfo"), changes: $("dl-changes"), exportBtn: $("dl-export"),
      grid: $("dl-grid"), head: $("dl-head"), rows: $("dl-rows"),
      addCol: $("dl-addcol"), selShown: $("dl-selshown"), clearFilters: $("dl-clearfilters"), fpop,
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
      const { shown, hidden } = this.#shownSelection();
      if (!shown.length) { this.toast("No selected row is shown — every selected row is hidden by a filter.", { warn: true }); return; }
      this.setValue(shown, Number(el.editCol.value), el.editVal.value, hidden);
    });
    el.exportBtn.addEventListener("click", () => this.exportExcel());
    el.addCol.addEventListener("click", () => {
      const name = prompt("Name of the new column:", "New column");
      if (name !== null) this.addColumn(name);
    });
    el.selShown.addEventListener("click", () => this.#selectShown());
    el.clearFilters.addEventListener("click", () => {
      this.filters.clear();
      this.sort = null;
      this.#renderHead();
      this.#applyView();
    });
    el.head.addEventListener("click", (e) => {
      const b = e.target.closest(".dl-fbtn");
      if (!b) return;
      const c = Number(b.dataset.c);
      if (!el.fpop.hidden && this.popCol === c) this.#closeFilter();
      else this.#openFilter(c, b);
    });
    el.grid.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") { e.preventDefault(); this.#selectShown(); }
    });
    document.addEventListener("mousedown", (e) => {
      if (!el.fpop.hidden && !el.fpop.contains(e.target) && !e.target.closest(".dl-fbtn")) this.#closeFilter();
    });

    el.grid.addEventListener("scroll", () => {
      if (!el.fpop.hidden) this.#closeFilter(); // popup is fixed-position; don't leave it floating off its column
      this.#queueRender();
    });
    new ResizeObserver(() => this.#queueRender()).observe(el.grid);
    el.rows.addEventListener("click", (e) => this.#onRowClick(e));
    el.rows.addEventListener("dblclick", (e) => this.#onCellDblClick(e));

    state.addEventListener("selection-changed", () => {
      if (!this.#fromGrid) this.#closeFilter(); // its counts would be stale for the new 3D rows
      this.#onModelSelection();
    });
    state.addEventListener("model-loaded", () => { this.#fillModelKeys(); if (this.data) this.link(); });
    state.addEventListener("model-cleared", () => { this.rowEls = null; this.elRows = new Map(); this.#showStats(); });

    window.addEventListener("beforeunload", (e) => {
      if (this.#dirty()) { e.preventDefault(); e.returnValue = ""; }
    });
  }

  /** True when there are edits (or added columns) made since the last export. */
  #dirty() {
    return (this.edits.size > 0 || this.sources.some((s) => s.added.length)) && this.editCounter !== this.exportedAt;
  }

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
    if (add && (this.filters.size || this.sort)) {
      this.toast("Column filters are still active — some rows of the added file(s) may be hidden. Use Clear filters to see all.", { warn: true });
    }
  }

  #reset() {
    this.sources = [];
    this.data = { headers: [], rows: [], rowSrc: [] };
    this.edits = new Map();
    this.editCounter = this.exportedAt = 0;
    this.selRows = new Set();
    this.anchor = null;
    this.keyCol = -1;
    this.filters = new Map();
    this.sort = null;
    this.#closeFilter();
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
    // columns made with "+ Column" before this file was added: give it them too (after its last column)
    let colCount = headers.length;
    const added = [];
    for (const { name } of this.sources[0]?.added ?? []) {
      const u = d.headers.indexOf(name);
      if (u >= 0 && !localCol.has(u)) {
        localCol.set(u, colCount);
        added.push({ local: colCount, name });
        colCount++;
      }
    }
    for (const row of d.rows) while (row.length < d.headers.length) row.push("");
    const s = this.sources.length;
    rows.forEach((local, lr) => {
      const row = new Array(d.headers.length).fill("");
      for (const [u, i] of localCol) row[u] = local[i] ?? "";
      d.rows.push(row);
      d.rowSrc.push([s, lr]);
    });
    this.sources.push({ fileName, workbook, sheetName, origin, localCol, rowCount: rows.length,
      colCount, added }); // added: [{ local, name }] — columns made with "+ Column"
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
    this.el.addCol.disabled = false;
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
    this.#refreshColumns();
    this.#showStats();
    this.#setView(this.#allRows()); // base = every row; the 3D selection (if synced) narrows it next
    this.#onModelSelection();
  }

  /** Column order, Edit/Link dropdowns and header — after a link or an added column. */
  #refreshColumns() {
    const { headers } = this.data;
    this.order = [this.keyCol, ...headers.keys()].filter((c, i, a) => a.indexOf(c) === i);
    const prevEditCol = this.el.editCol.value;
    this.el.editCol.innerHTML = headers
      .map((h, i) => (i === this.keyCol ? "" : `<option value="${i}">${esc(h)}</option>`)).join("");
    this.el.editCol.value = prevEditCol; // keep the user's choice across relinks
    if (!this.el.editCol.value) this.el.editCol.selectedIndex = 0;
    const prevKeyChoice = this.el.keyCol.value; // a pending (not yet linked) choice survives an added column
    this.el.keyCol.innerHTML = headers.map((h, i) => `<option value="${i}">${esc(h)}</option>`).join("");
    this.el.keyCol.value = prevKeyChoice !== "" ? prevKeyChoice : String(this.keyCol);
    if (!this.el.keyCol.value) this.el.keyCol.value = String(this.keyCol);
    this.#refreshSuggestions();
    this.#renderHead();
  }

  /**
   * Appends an empty, editable column to every loaded file (after its last
   * column). Export writes the header and any filled values.
   */
  addColumn(rawName) {
    const name = norm(rawName);
    if (!this.data || !name) return -1;
    if (this.data.headers.includes(name)) {
      alert(`A column named “${name}” already exists.`);
      return -1;
    }
    const c = this.data.headers.length;
    this.data.headers.push(name);
    for (const row of this.data.rows) row.push("");
    for (const src of this.sources) {
      src.localCol.set(c, src.colCount);
      src.added.push({ local: src.colCount, name });
      src.colCount++;
    }
    this.editCounter++;
    this.#refreshColumns();
    this.el.editCol.value = String(c);
    this.#refreshSuggestions();
    this.#updateChanges();
    this.#queueRender();
    this.toast(`Column “${name}” added — fill it (double-click a cell, or Apply to selected), then Export.`);
    return c;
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
    const a = this.anchor === null ? -1 : this.view.indexOf(this.anchor);
    if (e.shiftKey && a >= 0) {
      const b = this.view.indexOf(r);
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
    if (!this.data) { this.el.selInfo.textContent = ""; return; }
    const total = this.data.rows.length;
    const shown = this.view.length < total ? `${this.view.length.toLocaleString()} of ${total.toLocaleString()} rows shown · ` : "";
    this.el.selInfo.textContent =
      `${shown}${this.selRows.size.toLocaleString()} rows selected · ${this.state.selection.size.toLocaleString()} elements`;
  }

  /** Selected rows split into shown / hidden-by-filter (edits only touch shown rows, as in Excel). */
  #shownSelection() {
    const inView = new Set(this.view);
    const shown = [...this.selRows].filter((r) => inView.has(r));
    return { shown, hidden: this.selRows.size - shown.length };
  }

  #selectShown() {
    if (!this.data) return;
    this.selRows = new Set(this.view);
    this.anchor = this.view[0] ?? null;
    this.#pushSelectionTo3D();
    this.#queueRender();
  }

  // ---------- editing ----------

  /** True when row r's own file has column c (merged columns may be absent). */
  #hasCol(r, c) {
    return this.sources[this.data.rowSrc[r][0]].localCol.has(c);
  }

  /**
   * Sets column `c` to `text` on every row in `rowList`. Returns cells changed.
   * hiddenSkipped = selected rows left out because a filter hides them (reported only).
   */
  setValue(rowList, c, text, hiddenSkipped = 0) {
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
      (skipped ? ` — ${skipped} row${skipped === 1 ? "" : "s"} skipped (their file has no “${name}” column)` : "") +
      (hiddenSkipped ? ` — ${hiddenSkipped} selected row${hiddenSkipped === 1 ? "" : "s"} hidden by a filter left unchanged` : ""),
      { warn: skipped > 0 || hiddenSkipped > 0 });
    return changed;
  }

  get changedCells() {
    let n = 0;
    for (const m of this.edits.values()) n += m.size;
    return n;
  }

  #updateChanges() {
    const n = this.changedCells;
    const cols = this.sources[0]?.added.length ?? 0;
    const parts = [];
    if (n) parts.push(`${n.toLocaleString()} changed cell${n === 1 ? "" : "s"}`);
    if (cols) parts.push(`${cols} new column${cols === 1 ? "" : "s"}`);
    this.el.changes.textContent = parts.length && this.#dirty() ? `Unsaved: ${parts.join(", ")}` : "";
  }

  #onCellDblClick(e) {
    const cell = e.target.closest(".dl-cell");
    if (!cell || cell.dataset.c === undefined) return;
    const r = Number(cell.closest(".dl-row").dataset.r);
    const c = Number(cell.dataset.c);
    if (c === this.keyCol) { this.toast("The link column is read-only.", { warn: true }); return; }
    if (!this.#hasCol(r, c)) { this.toast("This row's file has no such column.", { warn: true }); return; }
    const multi = e.ctrlKey && this.selRows.has(r) && this.selRows.size > 1;
    const { shown, hidden } = multi ? this.#shownSelection() : { shown: [r], hidden: 0 };
    const targets = shown;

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
      if (commit) this.setValue(targets, c, input.value, hidden);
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
      if (multi && !edits.length && !src.added.length) return;
      // shallow copy: the loaded workbook stays pristine, so an export after a
      // revert can't keep a stale value from an earlier export
      const ws = { ...src.workbook.Sheets[src.sheetName] };
      const keyLocal = src.localCol.get(this.keyCol);
      const log = [["Excel row", `Link key (${headers[this.keyCol]})`, "Column", "Old value", "New value"]];
      for (const { local, name } of src.added) { // "+ Column" headers, after the file's own last column
        ws[XLSX.utils.encode_cell({ r: src.origin.r, c: src.origin.c + local })] = { t: "s", v: name };
        log.push([src.origin.r + 1, "", name, "", "(column added)"]);
      }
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
      range.e.c = Math.max(range.e.c, src.origin.c + src.colCount - 1); // include added columns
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

  /** Sets the base rows (all, or the 3D selection's); column filters + sort apply on top. */
  #setView(base) {
    this.baseView = base;
    this.#applyView();
  }

  #applyView() {
    let v = this.baseView;
    if (this.filters.size) v = v.filter((r) => this.#passes(r, -1));
    if (this.sort) {
      const { c, dir } = this.sort, rows = this.data.rows;
      // one key per row (blank / number / text) instead of re-parsing in every comparison
      const keyed = v.map((r) => [r, sortKey(rows[r][c])]);
      keyed.sort(([a, ka], [b, kb]) => {
        if (ka.blank || kb.blank) return (ka.blank - kb.blank) || a - b; // blanks last in both directions (Excel)
        return dir * compareKeys(ka, kb) || a - b;                      // stable
      });
      v = keyed.map(([r]) => r);
    }
    if (this.anchor !== null && !v.includes(this.anchor)) this.anchor = null; // no Shift-range from a hidden row
    this.view = v;
    this.el.grid.scrollTop = 0;
    this.el.clearFilters.hidden = !(this.filters.size || this.sort);
    this.#updateSelInfo();
    this.#queueRender();
  }

  /** True when row r passes every column filter except skipCol's. */
  #passes(r, skipCol) {
    const row = this.data.rows[r];
    for (const [c, allowed] of this.filters) {
      if (c !== skipCol && !allowed.has(norm(row[c]))) return false;
    }
    return true;
  }

  #renderHead() {
    const { headers } = this.data;
    const width = NUM_W + this.order.length * COL_W;
    this.el.head.style.width = this.el.rows.style.width = `${width}px`;
    const added = new Set(this.sources.flatMap((s) => s.added.map((a) => a.name)));
    this.el.head.innerHTML = `<div class="dl-cell dl-num" title="File number : Excel row">#</div>` + this.order.map((c) => {
      const filtered = this.filters.has(c);
      const sorted = this.sort?.c === c ? (this.sort.dir > 0 ? " ↑" : " ↓") : "";
      const tip = `${headers[c]}${filtered ? " — filtered" : ""}${sorted ? " — sorted" : ""}${added.has(headers[c]) ? " — new column" : ""}`;
      return `<div class="dl-cell dl-hcell${c === this.keyCol ? " dl-key" : ""}${added.has(headers[c]) ? " dl-newcol" : ""}" title="${esc(tip)}">` +
        `<span class="dl-hname">${esc(headers[c])}${c === this.keyCol ? " 🔗" : ""}${sorted}</span>` +
        `<button class="dl-fbtn${filtered || sorted ? " dl-factive" : ""}" data-c="${c}" title="Sort / filter">▾</button></div>`;
    }).join("");
  }

  // ---------- column filter / sort popup (Excel AutoFilter style) ----------

  #openFilter(c, anchorEl) {
    const { rows, headers } = this.data;
    const counts = new Map(); // values present after the OTHER columns' filters (Excel cascading)
    for (const r of this.baseView) {
      if (!this.#passes(r, c)) continue;
      const v = norm(rows[r][c]);
      counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    const values = sortValues([...counts.keys()]);
    const indexOf = new Map(values.map((v, i) => [v, i]));
    const current = this.filters.get(c);
    const checked = new Set(current ? values.filter((v) => current.has(v)) : values);
    // Editing an existing filter: values hidden from this list by OTHER columns' filters keep their
    // allowed/excluded state on OK (otherwise OK would silently drop or widen the filter).
    // Creating a new filter: it is exactly the ticked values, as in Excel.
    const listed = new Set(values);
    const columnValues = new Set(this.baseView.map((r) => norm(rows[r][c])));
    const keptOutside = current ? [...current].filter((v) => !listed.has(v)) : [];
    let query = "";
    const matching = () => (query ? values.filter((v) => (v || "(blanks)").toLowerCase().includes(query)) : values);

    const pop = this.el.fpop;
    this.popCol = c;
    pop.innerHTML = `
      <div class="dl-fp-title">${esc(headers[c])}</div>
      <button class="dl-fp-item" data-act="asc">Sort A → Z <span class="dl-dim">(smallest first)</span></button>
      <button class="dl-fp-item" data-act="desc">Sort Z → A <span class="dl-dim">(largest first)</span></button>
      <hr>
      <input class="dl-fp-search" placeholder="Search values">
      <label class="dl-fp-row dl-fp-all"><input type="checkbox" data-all> (Select all)</label>
      <div class="dl-fp-list"></div>
      <div class="dl-fp-note dl-dim"></div>
      <div class="dl-fp-foot">
        <button class="btn" data-act="clear">Clear filter</button>
        <span class="dl-right"><button class="btn btn-primary" data-act="ok">OK</button>
        <button class="btn" data-act="cancel">Cancel</button></span>
      </div>`;
    const list = pop.querySelector(".dl-fp-list");
    const all = pop.querySelector("[data-all]");
    const note = pop.querySelector(".dl-fp-note");
    const renderList = () => {
      const m = matching();
      list.innerHTML = m.slice(0, MAX_FILTER_ITEMS).map((v) =>
        `<label class="dl-fp-row"><input type="checkbox" data-i="${indexOf.get(v)}"${checked.has(v) ? " checked" : ""}>` +
        `<span class="dl-fp-val">${v === "" ? "<em>(Blanks)</em>" : esc(v)}</span><span class="dl-dim">${counts.get(v).toLocaleString()}</span></label>`).join("");
      note.textContent = m.length > MAX_FILTER_ITEMS
        ? `${(m.length - MAX_FILTER_ITEMS).toLocaleString()} more values not listed — type to narrow` : (m.length ? "" : "No matching values");
      const n = m.filter((v) => checked.has(v)).length;
      all.checked = m.length > 0 && n === m.length;
      all.indeterminate = n > 0 && n < m.length;
    };
    const apply = () => {
      const m = query ? new Set(matching()) : null;
      if (m && !m.size) { this.#closeFilter(); return; } // search matched nothing: change nothing (Excel disables OK)
      if (!current && !m && checked.size === values.length) { this.#closeFilter(); return; } // OK, nothing changed
      const allowed = new Set([...checked].filter((v) => !m || m.has(v))); // with a search: matching ticked values only
      for (const v of keptOutside) allowed.add(v);
      // allows every value the column has = no filter (so later-loaded values aren't hidden by it)
      if ([...columnValues].every((v) => allowed.has(v))) this.filters.delete(c);
      else this.filters.set(c, allowed);
      this.#closeFilter();
      this.#renderHead();
      this.#applyView();
    };

    pop.onchange = (e) => {
      const t = e.target;
      if (t.dataset.all !== undefined) {
        for (const v of matching()) t.checked ? checked.add(v) : checked.delete(v);
      } else if (t.dataset.i !== undefined) {
        const v = values[Number(t.dataset.i)];
        t.checked ? checked.add(v) : checked.delete(v);
      } else {
        // e.g. the search box's own "change" on blur — fires mid-click when a
        // checkbox is clicked; re-rendering then would swallow that click
        return;
      }
      renderList();
    };
    pop.oninput = (e) => {
      if (!e.target.classList.contains("dl-fp-search")) return;
      query = e.target.value.trim().toLowerCase();
      renderList();
    };
    pop.onclick = (e) => {
      const act = e.target.closest("[data-act]")?.dataset.act;
      if (act === "asc" || act === "desc") {
        this.sort = { c, dir: act === "asc" ? 1 : -1 };
        this.#closeFilter();
        this.#renderHead();
        this.#applyView();
      } else if (act === "clear") {
        this.filters.delete(c);
        if (this.sort?.c === c) this.sort = null;
        this.#closeFilter();
        this.#renderHead();
        this.#applyView();
      } else if (act === "ok") apply();
      else if (act === "cancel") this.#closeFilter();
    };
    pop.onkeydown = (e) => {
      if (e.key === "Escape") { e.stopPropagation(); this.#closeFilter(); }
      else if (e.key === "Enter" && e.target.classList.contains("dl-fp-search")) apply();
    };
    renderList();

    // place under the ▾ (or above it when the bottom panel leaves no room)
    pop.hidden = false;
    const r = anchorEl.getBoundingClientRect();
    pop.style.left = `${Math.max(4, Math.min(r.right - 280, window.innerWidth - 290))}px`;
    const below = window.innerHeight - r.bottom - 8, above = r.top - 8;
    if (below >= 320 || below >= above) {
      pop.style.top = `${r.bottom + 2}px`; pop.style.bottom = "";
      pop.style.maxHeight = `${below}px`;
    } else {
      pop.style.bottom = `${window.innerHeight - r.top + 2}px`; pop.style.top = "";
      pop.style.maxHeight = `${above}px`;
    }
    pop.querySelector(".dl-fp-search").focus();
  }

  #closeFilter() {
    if (!this.el?.fpop) return;
    this.el.fpop.hidden = true;
    this.el.fpop.innerHTML = "";
    this.popCol = null;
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
  if (typeof original === "number" && PLAIN_NUMBER.test(t.trim())) return Number(t);
  return t;
}

/** Precomputed sort key: blank flag, number (or numeric text) or null, text. */
function sortKey(v) {
  const s = norm(v);
  return { blank: s === "", num: asNumber(v), str: s };
}

/** Numbers numerically and before text (like Excel), text in natural order. */
function compareKeys(ka, kb) {
  if (ka.num !== null && kb.num !== null) return ka.num - kb.num;
  if (ka.num !== null) return -1;
  if (kb.num !== null) return 1;
  return collator.compare(ka.str, kb.str);
}

/** Filter checklist order: same as the sort, "(Blanks)" last. */
function sortValues(values) {
  return values.map((v) => [v, sortKey(v)])
    .sort(([, ka], [, kb]) => (ka.blank - kb.blank) || compareKeys(ka, kb))
    .map(([v]) => v);
}

function asNumber(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const t = norm(v);
  return t && PLAIN_NUMBER.test(t) ? Number(t) : null;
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
.dl-hcell { display: flex; align-items: center; gap: 2px; padding-right: 2px; }
.dl-hname { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; }
.dl-fbtn { flex: 0 0 18px; height: 18px; padding: 0; border: 1px solid var(--border); border-radius: 3px;
  background: var(--bg-panel); color: var(--text-dim); font-size: 11px; line-height: 16px; cursor: pointer; }
.dl-fbtn:hover { border-color: var(--accent); color: var(--text); }
.dl-fbtn.dl-factive { background: var(--accent); border-color: var(--accent); color: #fff; }
.dl-newcol { box-shadow: inset 0 -2px 0 #2ea06a; }
#dl-fpop { position: fixed; z-index: 1000; width: 280px; display: flex; flex-direction: column; gap: 4px;
  padding: 8px; background: var(--bg-panel); color: var(--text); border: 1px solid var(--border);
  border-radius: 6px; box-shadow: 0 6px 24px rgba(0,0,0,0.45); font-size: 12px; box-sizing: border-box;
  overflow: auto; }
#dl-fpop[hidden] { display: none; }
#dl-fpop hr { border: 0; border-top: 1px solid var(--border); margin: 2px 0; width: 100%; }
.dl-fp-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dl-fp-item { text-align: left; background: none; border: 0; color: var(--text); padding: 4px 6px;
  border-radius: 4px; font: inherit; cursor: pointer; }
.dl-fp-item:hover { background: var(--bg-panel-2); }
.dl-fp-search { background: var(--bg-panel-2); color: var(--text); border: 1px solid var(--border);
  border-radius: 4px; padding: 4px 6px; font: inherit; }
.dl-fp-list { flex: 1 1 auto; min-height: 60px; max-height: 260px; overflow: auto;
  border: 1px solid var(--border); border-radius: 4px; padding: 2px 0; }
.dl-fp-row { display: flex; align-items: center; gap: 6px; padding: 1px 6px; cursor: pointer; }
.dl-fp-row:hover { background: var(--bg-panel-2); }
.dl-fp-val { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dl-fp-foot { display: flex; align-items: center; gap: 6px; }
`;

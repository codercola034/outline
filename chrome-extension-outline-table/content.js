/**
 * Outline Table Tools — content script
 * Enhances `.table-wrapper` tables with sort, filter, and pinned columns (DOM-only).
 */

const WRAPPER_SELECTOR = ".table-wrapper";
const HOST_CLASS = "outline-table-tools-host";
const PIN_CLASS = "outline-table-tools-pin-cell";
const PIN_BG_CLASS = "outline-table-tools-pin-bg";
const STORAGE_PREFIX = "outlineTableTools:v1";

/** Debounce document scans — editor emits constant mutations while typing. */
const SCAN_DEBOUNCE_MS = 500;

/** @type {WeakMap<Element, TableToolState>} */
const tableState = new WeakMap();

/** Toolbar div → state (for teardown when orphan host removed). */
/** @type {WeakMap<Element, TableToolState>} */
const toolbarHostToState = new WeakMap();

/** @type {number | undefined} */
let scanDebounceTimer;

/** @type {boolean} */
let scanScheduled = false;

/**
 * @typedef {object} TableToolState
 * @property {HTMLDivElement} wrapper
 * @property {HTMLTableElement} table
 * @property {HTMLElement} scrollHost
 * @property {HTMLDivElement} toolbarHost
 * @property {HTMLDivElement} bar
 * @property {number} columnCount
 * @property {boolean} complex
 * @property {boolean} hasHeaderRow
 * @property {number} sortColumnIndex
 * @property {"asc"|"desc"} sortDirection
 * @property {string} filterText
 * @property {number} filterColumnIndex
 * @property {number} pinCount
 * @property {ResizeObserver | null} resizeObserver
 */

function log(...args) {
  console.debug("[Outline Table Tools]", ...args);
}

/**
 * Ignore mutations from our toolbar and unrelated subtrees.
 *
 * @param {MutationRecord[]} mutations
 * @returns {boolean}
 */
function mutationsMayAddTableWrapper(mutations) {
  for (let m = 0; m < mutations.length; m++) {
    const rec = mutations[m];
    if (rec.type !== "childList") {
      continue;
    }

    const nodes = rec.addedNodes;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.nodeType !== Node.ELEMENT_NODE) {
        continue;
      }
      const el = /** @type {Element} */ (n);
      if (el.closest(`.${HOST_CLASS}`)) {
        continue;
      }
      if (el.matches(WRAPPER_SELECTOR)) {
        return true;
      }
      if (el.querySelector(WRAPPER_SELECTOR)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * React often replaces `.table-wrapper` nodes; our toolbar is left behind without the
 * WeakMap entry. Schedule cleanup when table wrappers are removed.
 *
 * @param {MutationRecord[]} mutations
 * @returns {boolean}
 */
function mutationsMayRemoveTableWrapper(mutations) {
  for (let m = 0; m < mutations.length; m++) {
    const rec = mutations[m];
    if (rec.type !== "childList") {
      continue;
    }
    const removed = rec.removedNodes;
    for (let i = 0; i < removed.length; i++) {
      const n = removed[i];
      if (n.nodeType !== Node.ELEMENT_NODE) {
        continue;
      }
      const el = /** @type {Element} */ (n);
      if (el.matches(WRAPPER_SELECTOR)) {
        return true;
      }
      if (el.querySelector?.(WRAPPER_SELECTOR)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Disconnect observers for a toolbar state (wrapper still in WeakMap).
 *
 * @param {TableToolState} state
 */
function teardownToolbarState(state) {
  if (state.resizeObserver) {
    try {
      state.resizeObserver.disconnect();
    } catch {
      /* ignore */
    }
    state.resizeObserver = null;
  }
}

/**
 * Remove toolbar hosts that no longer sit immediately before a `.table-wrapper`
 * (orphans left after React replaced the table node).
 */
function removeOrphanToolbarHosts() {
  const hosts = document.querySelectorAll(`.${HOST_CLASS}`);
  hosts.forEach((host) => {
    const next = host.nextElementSibling;
    if (!next || !next.matches(WRAPPER_SELECTOR)) {
      const st = toolbarHostToState.get(host);
      if (st) {
        teardownToolbarState(st);
      }
      host.remove();
    }
  });
}

/**
 * If a new wrapper already has our toolbar as previous sibling (remount), drop the stale bar.
 *
 * @param {HTMLDivElement} wrapper
 */
function removeStaleToolbarBeforeWrapper(wrapper) {
  const prev = wrapper.previousElementSibling;
  if (prev && prev.classList.contains(HOST_CLASS)) {
    const st = toolbarHostToState.get(prev);
    if (st) {
      teardownToolbarState(st);
    }
    prev.remove();
  }
}

function scheduleScanDocument() {
  if (scanScheduled) {
    return;
  }
  scanScheduled = true;
  clearTimeout(scanDebounceTimer);
  scanDebounceTimer = window.setTimeout(() => {
    scanScheduled = false;
    scanDocument();
  }, SCAN_DEBOUNCE_MS);
}

/**
 * Outline tables often use `tbody` only; first row may be all `<th>` (header).
 *
 * @param {HTMLTableElement} table
 * @returns {{ headerRows: HTMLTableRowElement[], dataRows: HTMLTableRowElement[] }}
 */
function getTableBodySections(table) {
  const tbody = table.tBodies[0];
  if (!tbody) {
    return { headerRows: [], dataRows: [] };
  }

  const rows = Array.from(tbody.querySelectorAll("tr"));
  if (rows.length === 0) {
    return { headerRows: [], dataRows: [] };
  }

  if (table.tHead && table.tHead.rows.length > 0) {
    return { headerRows: [], dataRows: rows };
  }

  const first = rows[0];
  const cells = first.querySelectorAll("th, td");
  if (cells.length === 0) {
    return { headerRows: [], dataRows: rows };
  }

  const allTh = Array.from(cells).every(
    (c) => c.tagName.toLowerCase() === "th"
  );

  if (allTh) {
    return { headerRows: [first], dataRows: rows.slice(1) };
  }

  return { headerRows: [], dataRows: rows };
}

/**
 * @param {HTMLTableElement} table
 * @returns {{ columnCount: number, complex: boolean, hasHeaderRow: boolean }}
 */
function analyzeTable(table) {
  let columnCount = 0;
  let complex = false;

  const cells = table.querySelectorAll("th, td");
  cells.forEach((cell) => {
    const el = /** @type {HTMLTableCellElement} */ (cell);
    const rs = Number(el.rowSpan) || 1;
    const cs = Number(el.colSpan) || 1;
    if (rs > 1 || cs > 1) {
      complex = true;
    }
  });

  const firstRow = table.querySelector("tr");
  if (firstRow) {
    columnCount = countLogicalColumns(firstRow);
  }

  const thead = table.querySelector("thead");
  const firstBodyRow = table.querySelector("tbody tr") || table.querySelector("tr");
  let hasHeaderRow = false;
  if (thead && thead.querySelector("tr")) {
    hasHeaderRow = true;
  } else if (firstBodyRow) {
    const cells = firstBodyRow.querySelectorAll("th, td");
    hasHeaderRow =
      cells.length > 0 &&
      Array.from(cells).every((c) => c.tagName.toLowerCase() === "th");
  }

  return { columnCount, complex, hasHeaderRow };
}

/**
 * @param {HTMLTableRowElement} row
 */
function countLogicalColumns(row) {
  let count = 0;
  row.querySelectorAll("th, td").forEach((cell) => {
    count += Number(/** @type {HTMLTableCellElement} */ (cell).colSpan) || 1;
  });
  return count;
}

/**
 * @param {HTMLTableRowElement} row
 * @param {number} columnIndex
 * @returns {HTMLTableCellElement | null}
 */
function getCellAtColumn(row, columnIndex) {
  let idx = 0;
  const cells = row.querySelectorAll("th, td");
  for (let i = 0; i < cells.length; i++) {
    const cell = /** @type {HTMLTableCellElement} */ (cells[i]);
    const span = Number(cell.colSpan) || 1;
    if (columnIndex >= idx && columnIndex < idx + span) {
      return cell;
    }
    idx += span;
  }
  return null;
}

/**
 * @param {HTMLTableCellElement} cell
 */
function cellPlainText(cell) {
  return (cell.innerText || "").replace(/\s+/g, " ").trim();
}

/**
 * @param {string} a
 * @param {string} b
 * @param {"asc"|"desc"} dir
 */
function compareValues(a, b, dir) {
  const emptyA = !a;
  const emptyB = !b;
  if (emptyA && emptyB) {
    return 0;
  }
  if (emptyA) {
    return 1;
  }
  if (emptyB) {
    return -1;
  }

  const numA = parseFloat(a.replace(/[$,\s]/g, ""));
  const numB = parseFloat(b.replace(/[$,\s]/g, ""));
  const bothNumeric =
    !Number.isNaN(numA) &&
    !Number.isNaN(numB) &&
    /^[\s$-.\d,]+$/.test(a) &&
    /^[\s$-.\d,]+$/.test(b);

  let cmp = 0;
  if (bothNumeric) {
    cmp = numA - numB;
  } else {
    cmp = a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
  }
  return dir === "asc" ? cmp : -cmp;
}

/**
 * @param {TableToolState} state
 */
function applySort(state) {
  const { table, columnCount, complex, sortColumnIndex, sortDirection } = state;
  if (complex || columnCount < 1) {
    return;
  }

  const tbody = table.tBodies[0];
  if (!tbody) {
    return;
  }

  const { headerRows, dataRows } = getTableBodySections(table);
  if (dataRows.length === 0) {
    return;
  }

  const sorted = [...dataRows];
  sorted.sort((rowA, rowB) => {
    const ca = getCellAtColumn(rowA, sortColumnIndex);
    const cb = getCellAtColumn(rowB, sortColumnIndex);
    const ta = ca ? cellPlainText(ca) : "";
    const tb = cb ? cellPlainText(cb) : "";
    return compareValues(ta, tb, sortDirection);
  });

  const fragment = document.createDocumentFragment();
  headerRows.forEach((r) => fragment.appendChild(r));
  sorted.forEach((r) => fragment.appendChild(r));
  tbody.appendChild(fragment);
  applyPin(state);
}

/**
 * @param {TableToolState} state
 */
function applyFilter(state) {
  const { table, filterColumnIndex, filterText } = state;
  const tbody = table.tBodies[0];
  if (!tbody) {
    return;
  }

  const q = filterText.trim().toLowerCase();
  const { headerRows, dataRows } = getTableBodySections(table);

  dataRows.forEach((row) => {
    const cell = getCellAtColumn(row, filterColumnIndex);
    const text = cell ? cellPlainText(cell).toLowerCase() : "";
    row.style.display = q === "" || text.includes(q) ? "" : "none";
  });

  headerRows.forEach((row) => {
    row.style.display = "";
  });

  if (table.tHead) {
    Array.from(table.tHead.rows).forEach((row) => {
      row.style.display = "";
    });
  }

  applyPin(state);
}


/**
 * @param {HTMLTableCellElement} cell
 */
function resolvePinBackground(cell) {
  const bg = getComputedStyle(cell).backgroundColor;
  if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") {
    return bg;
  }
  const thead = cell.closest("thead");
  const wrap = cell.closest(".table-wrapper");
  const probe = wrap || cell.closest("article") || document.body;
  const fallback = getComputedStyle(probe).backgroundColor || "#ffffff";
  return fallback;
}

/**
 * @param {TableToolState} state
 */
function clearPinStyles(state) {
  state.table.querySelectorAll(`.${PIN_CLASS}`).forEach((el) => {
    const cell = /** @type {HTMLTableCellElement} */ (el);
    cell.classList.remove(PIN_CLASS, PIN_BG_CLASS);
    cell.style.position = "";
    cell.style.left = "";
    cell.style.zIndex = "";
    cell.style.boxShadow = "";
    cell.style.removeProperty("--outline-pin-bg");
  });
}

/**
 * @param {TableToolState} state
 */
function applyPin(state) {
  clearPinStyles(state);

  const { table, scrollHost, columnCount, complex, pinCount } = state;
  if (complex || pinCount <= 0 || columnCount < 1) {
    return;
  }

  const maxPin = Math.min(pinCount, columnCount);
  const thead = table.querySelector("thead");
  const { headerRows: bodyHeaderRows, dataRows } = getTableBodySections(table);
  const sectionRows = [
    ...(thead ? Array.from(thead.querySelectorAll("tr")) : []),
    ...bodyHeaderRows,
    ...dataRows,
  ];

  /** @type {number[]} */
  const leftOffsets = new Array(maxPin).fill(0);
  const measureRow =
    sectionRows.find((r) => !r.querySelector("td")) || sectionRows[0] || null;
  if (!measureRow) {
    return;
  }

  for (let c = 0; c < maxPin; c++) {
    const cell = getCellAtColumn(/** @type {HTMLTableRowElement} */ (measureRow), c);
    if (!cell) {
      continue;
    }
    leftOffsets[c] = cell.offsetLeft;
  }

  const isRtl =
    getComputedStyle(table).direction === "rtl" ||
    getComputedStyle(scrollHost).direction === "rtl";

  sectionRows.forEach((row) => {
    const tr = /** @type {HTMLTableRowElement} */ (row);
    if (tr.style.display === "none") {
      return;
    }
    const isHeader =
      !!tr.closest("thead") || tr.querySelector("th") !== null;
    for (let c = 0; c < maxPin; c++) {
      const cell = getCellAtColumn(tr, c);
      if (!cell) {
        continue;
      }
      const bg = resolvePinBackground(cell);
      cell.style.setProperty("--outline-pin-bg", bg);
      cell.classList.add(PIN_CLASS, PIN_BG_CLASS);
      cell.style.position = "sticky";
      if (isRtl) {
        cell.style.right = `${leftOffsets[c]}px`;
        cell.style.left = "";
      } else {
        cell.style.left = `${leftOffsets[c]}px`;
        cell.style.right = "";
      }
      cell.style.zIndex = isHeader ? String(5 + c) : String(3 + c);
      cell.style.boxShadow = isRtl
        ? "4px 0 6px -2px rgba(0,0,0,0.12)"
        : "4px 0 6px -2px rgba(0,0,0,0.12)";
    }
  });
}

/**
 * @param {TableToolState} state
 */
function refreshToolbarDisabled(state) {
  const disabled = state.complex;
  if (state.bar) {
    state.bar.dataset.disabled = disabled ? "true" : "false";
    state.bar.querySelectorAll("button, input, select").forEach((el) => {
      /** @type {HTMLButtonElement | HTMLInputElement | HTMLSelectElement} */ (el).disabled =
        disabled;
    });
  }
}

/**
 * @param {TableToolState} state
 */
function persistState(state) {
  try {
    const key = storageKeyForPage();
    const payload = {
      sortColumnIndex: state.sortColumnIndex,
      sortDirection: state.sortDirection,
      filterText: state.filterText,
      filterColumnIndex: state.filterColumnIndex,
      pinCount: state.pinCount,
    };
    chrome.storage.local.set({ [key]: payload }, () => {});
  } catch {
    /* ignore */
  }
}

/**
 * @param {TableToolState} state
 * @param {Record<string, unknown>} saved
 */
function applySavedPreferences(state, saved) {
  if (typeof saved.sortColumnIndex === "number") {
    state.sortColumnIndex = Math.max(
      0,
      Math.min(saved.sortColumnIndex, state.columnCount - 1)
    );
  }
  if (saved.sortDirection === "asc" || saved.sortDirection === "desc") {
    state.sortDirection = saved.sortDirection;
  }
  if (typeof saved.filterColumnIndex === "number") {
    state.filterColumnIndex = Math.max(
      0,
      Math.min(saved.filterColumnIndex, state.columnCount - 1)
    );
  }
  if (typeof saved.filterText === "string") {
    state.filterText = saved.filterText;
  }
  if (typeof saved.pinCount === "number") {
    state.pinCount = Math.max(0, Math.min(saved.pinCount, state.columnCount));
  }
}

function storageKeyForPage() {
  return `${STORAGE_PREFIX}:${location.hostname}:${location.pathname}`;
}

/**
 * @param {TableToolState} state
 */
function bindToolbarControls(state) {
  const bar = state.bar;
  const colSelect = /** @type {HTMLSelectElement | null} */ (
    bar.querySelector('[data-action="col-select"]')
  );
  const sortAsc = /** @type {HTMLButtonElement | null} */ (
    bar.querySelector('[data-action="sort-asc"]')
  );
  const sortDesc = /** @type {HTMLButtonElement | null} */ (
    bar.querySelector('[data-action="sort-desc"]')
  );
  const filterCol = /** @type {HTMLSelectElement | null} */ (
    bar.querySelector('[data-action="filter-col"]')
  );
  const filterInput = /** @type {HTMLInputElement | null} */ (
    bar.querySelector('[data-action="filter-input"]')
  );
  const pinInput = /** @type {HTMLInputElement | null} */ (
    bar.querySelector('[data-action="pin-count"]')
  );

  const fillColOptions = () => {
    const opts = Array.from({ length: state.columnCount }, (_, i) => i);
    if (colSelect) {
      colSelect.innerHTML = opts
        .map((i) => `<option value="${i}">Column ${i + 1}</option>`)
        .join("");
      colSelect.value = String(state.sortColumnIndex);
    }
    if (filterCol) {
      filterCol.innerHTML = opts
        .map((i) => `<option value="${i}">Column ${i + 1}</option>`)
        .join("");
      filterCol.value = String(state.filterColumnIndex);
    }
  };

  fillColOptions();

  if (filterInput) {
    filterInput.value = state.filterText;
  }
  if (pinInput) {
    pinInput.value = String(state.pinCount);
    pinInput.max = String(state.columnCount);
  }

  colSelect?.addEventListener("change", () => {
    state.sortColumnIndex = Number(colSelect.value);
    persistState(state);
  });

  sortAsc?.addEventListener("click", () => {
    state.sortDirection = "asc";
    applySort(state);
    persistState(state);
  });

  sortDesc?.addEventListener("click", () => {
    state.sortDirection = "desc";
    applySort(state);
    persistState(state);
  });

  filterCol?.addEventListener("change", () => {
    state.filterColumnIndex = Number(filterCol.value);
    applyFilter(state);
    persistState(state);
  });

  filterInput?.addEventListener("input", () => {
    state.filterText = filterInput.value;
    applyFilter(state);
    persistState(state);
  });

  pinInput?.addEventListener("change", () => {
    let v = Number(pinInput.value);
    if (Number.isNaN(v) || v < 0) {
      v = 0;
    }
    state.pinCount = Math.min(v, state.columnCount);
    pinInput.value = String(state.pinCount);
    applyPin(state);
    persistState(state);
  });

  /** Debounce pin updates — applyPin mutates styles and can retrigger ResizeObserver. */
  /** @type {number | undefined} */
  let pinDebounceTimer;
  /** @type {ResizeObserverCallback} */
  const roCb = () => {
    clearTimeout(pinDebounceTimer);
    pinDebounceTimer = window.setTimeout(() => {
      applyPin(state);
    }, 50);
  };
  state.resizeObserver = new ResizeObserver(roCb);
  state.resizeObserver.observe(state.scrollHost);
}

/**
 * @param {HTMLDivElement} wrapper
 */
function mountToolbar(wrapper) {
  removeStaleToolbarBeforeWrapper(wrapper);

  if (wrapper.dataset.outlineToolsMounted === "1") {
    return;
  }
  wrapper.dataset.outlineToolsMounted = "1";

  const table = wrapper.querySelector("table");
  if (!table) {
    return;
  }

  const scrollHost =
    /** @type {HTMLElement} */ (wrapper.querySelector(".table-scrollable")) ||
    wrapper;

  const { columnCount, complex, hasHeaderRow } = analyzeTable(table);
  if (columnCount < 1) {
    return;
  }

  /** @type {TableToolState} */
  const state = {
    wrapper,
    table,
    scrollHost,
    toolbarHost: document.createElement("div"),
    bar: document.createElement("div"),
    columnCount,
    complex,
    hasHeaderRow,
    sortColumnIndex: 0,
    sortDirection: "asc",
    filterText: "",
    filterColumnIndex: 0,
    pinCount: 0,
    resizeObserver: null,
  };

  state.toolbarHost.className = HOST_CLASS;
  state.bar.className = "outline-table-tools-bar";
  state.bar.innerHTML = `
    <div class="outline-table-tools-row">
      <span class="outline-table-tools-label">Table tools</span>
      <label>Sort column
        <select data-action="col-select"></select>
      </label>
      <button type="button" data-action="sort-asc">Sort A→Z</button>
      <button type="button" data-action="sort-desc">Sort Z→A</button>
      <label>Filter column
        <select data-action="filter-col"></select>
      </label>
      <input type="text" data-action="filter-input" placeholder="Contains…" aria-label="Filter text" />
      <label>Pin columns (left)
        <input type="number" data-action="pin-count" min="0" step="1" value="0" />
      </label>
    </div>
    <div class="outline-table-tools-hint" data-role="hint"></div>
  `;

  const hint = state.bar.querySelector('[data-role="hint"]');
  if (hint) {
    hint.textContent = complex
      ? "Sort/filter/pin disabled: merged cells (rowspan/colspan) detected."
      : "Client-side only — does not change the saved document. Works best on simple grids.";
  }

  state.toolbarHost.appendChild(state.bar);
  wrapper.parentElement?.insertBefore(state.toolbarHost, wrapper);

  tableState.set(wrapper, state);
  toolbarHostToState.set(state.toolbarHost, state);
  refreshToolbarDisabled(state);

  chrome.storage.local.get(storageKeyForPage(), (items) => {
    const saved = items[storageKeyForPage()];
    if (saved && typeof saved === "object") {
      applySavedPreferences(state, /** @type {Record<string, unknown>} */ (saved));
    }
    bindToolbarControls(state);
    applyFilter(state);
    applyPin(state);
  });
}

function scanDocument() {
  removeOrphanToolbarHosts();
  document.querySelectorAll(WRAPPER_SELECTOR).forEach((el) => {
    mountToolbar(/** @type {HTMLDivElement} */ (el));
  });
}

function initObserver() {
  const observer = new MutationObserver((mutations) => {
    const removedWrapper = mutationsMayRemoveTableWrapper(mutations);
    if (removedWrapper) {
      removeOrphanToolbarHosts();
    }
    const needScan =
      mutationsMayAddTableWrapper(mutations) || removedWrapper;
    if (!needScan) {
      return;
    }
    scheduleScanDocument();
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
}

function init() {
  scanDocument();
  initObserver();
  log("initialized on", location.href);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}

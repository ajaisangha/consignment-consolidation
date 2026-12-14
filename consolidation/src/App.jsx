import Papa from "papaparse";
import ExcelJS from "exceljs";
import React, {
  useState,
  useRef,
  useMemo,
  useCallback,
  useEffect,
} from "react";
import {
  doc,
  onSnapshot,
  setDoc,
  deleteDoc,
  serverTimestamp,
} from "firebase/firestore";
import { db } from "./firebase";
import "./App.css";

const MAX_CAPACITY = 40;
const MAX_CONSIGNMENTS = 9;
const STATE_DOC = doc(db, "apps", "consolidation");

const parseTotes = (value, { useDenominator = false } = {}) => {
  if (value == null) return 0;
  const str = String(value).trim();
  if (!str) return 0;

  const slash = str.match(/(\d+)\s*\/\s*(\d+)/);
  if (slash) return Number(slash[useDenominator ? 2 : 1]) || 0;

  const match = str.match(/\d+/);
  return match ? Number(match[0]) || 0 : 0;
};

const getColorClass = (totes) =>
  totes < 20 ? "green" : totes < 30 ? "orange" : "red";

const sectionKey = (id, type) => `${id}|${type}`;

const makeRoutes = (n) =>
  Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    subRoutes: [
      { id: 1, from: null, tos: [] },
      { id: 2, from: null, tos: [] },
    ],
  }));

/* ---------- Dolly helpers ---------- */

const DOLLY_ROWS = [1, 2, 3, 4, 5];
const DOLLY_LEVELS = ["B", "A"];
const DOLLY_CAPACITY = 20;

// Ambient = orange, chill = blue (dialog and top band of the copied image)
const SECTION_COLORS = {
  ambient: "#FED7AA",
  chill: "#BAE6FD",
};
const getSectionBg = (type) => SECTION_COLORS[type] || "#FFFFFF";

const emptyDollies = () => [
  { number: "", cells: {} },
  { number: "", cells: {} },
];

const countTotes = (dollies) =>
  (dollies || []).reduce(
    (n, d) => n + Object.values((d && d.cells) || {}).filter(Boolean).length,
    0
  );

// Makes data loaded from the cloud safe to render (old / damaged records)
const normalizeDollyData = (raw) => {
  const result = {};
  if (!raw || typeof raw !== "object") return result;
  Object.entries(raw).forEach(([key, value]) => {
    const arr = Array.isArray(value) ? value : [];
    result[key] = [0, 1].map((i) => {
      const d = arr[i] || {};
      return {
        number: typeof d.number === "string" ? d.number : "",
        cells: d.cells && typeof d.cells === "object" ? d.cells : {},
      };
    });
  });
  return result;
};

const normalizeSavedState = (d) => {
  const data = d || {};
  const routesNeeded = Number(data.routesNeeded) || 0;
  let routes = Array.isArray(data.routes)
    ? data.routes.map((r, i) => ({
        id: r && r.id != null ? r.id : i + 1,
        subRoutes: (Array.isArray(r && r.subRoutes) ? r.subRoutes : []).map(
          (sr, j) => ({
            id: sr && sr.id != null ? sr.id : j + 1,
            from: sr && sr.from ? sr.from : null,
            tos: Array.isArray(sr && sr.tos) ? sr.tos : [],
          })
        ),
      }))
    : [];
  if (routesNeeded > 0 && routes.length === 0) routes = makeRoutes(routesNeeded);

  return {
    consignments: Array.isArray(data.consignments) ? data.consignments : [],
    suggestions: Array.isArray(data.suggestions) ? data.suggestions : [],
    routes,
    routesNeeded,
    dollyData: normalizeDollyData(data.dollyData),
  };
};

// Pasted position -> grid cell (same rule for both dollies; dolly 1 shows
// columns A/B, dolly 2 shows columns C/D).
//   1->col1 row1, 2->col2 row1, 3->col1 row2, 4->col2 row2, ... 10->col2 row5
//   F -> "A" line of the row, B -> "B" line of the row
const positionToCell = (num, letter) => {
  if (num < 1 || num > 10) return null;
  const side = (num - 1) % 2;
  const row = Math.ceil(num / 2);
  const l = letter.toUpperCase();
  const level = l === "F" ? "A" : l === "B" ? "B" : null;
  if (!level) return null;
  return `${side}-${row}-${level}`;
};

// Reads "DT1127481 \n 5B \n 21:15" style blocks
const parseToteList = (text) => {
  const re = /([A-Za-z]{2}\d+)\s+(\d+)\s*([A-Za-z])(?![A-Za-z0-9])/g;
  const cells = {};
  let found = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    found += 1;
    const key = positionToCell(Number(match[2]), match[3]);
    if (key) cells[key] = match[1].toUpperCase();
  }
  return { cells, found, placed: Object.keys(cells).length };
};

const safeName = (s) => s.replace(/[^a-z0-9]+/gi, "_");

// Draws the dolly grid onto a canvas. Only the top band (behind the route id)
// is colored; paste boxes, counters and "Clear dolly" links are not drawn.
const renderDolliesCanvas = (title, dollies, bgColor) => {
  const S = 3; // sharpness (stays readable when pasted and resized)
  const edge = 1; // keeps the outer border lines from being clipped
  const titleH = 56;
  const bandPadTop = 10;
  const bandH = bandPadTop + titleH;
  const gap = 10;
  const rownumW = 56;
  const levelW = 40;
  const cellW = 190;
  const headH1 = 52;
  const headH2 = 40;
  const rowH = 46;
  const cornerW = rownumW + levelW;

  const W = edge * 2 + cornerW + cellW * 4;
  const H = bandH + gap + headH1 + headH2 + rowH * 10 + edge;

  const canvas = document.createElement("canvas");
  canvas.width = W * S;
  canvas.height = H * S;
  const ctx = canvas.getContext("2d");
  ctx.scale(S, S);

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W, H);

  ctx.fillStyle = bgColor;
  ctx.fillRect(0, 0, W, bandH);

  const box = (x, y, w, h, fill) => {
    ctx.fillStyle = fill;
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = "#1f2937";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x, y, w, h);
  };

  const text = (str, x, y, w, h, font, color = "#0f172a") => {
    if (!str) return;
    ctx.fillStyle = color;
    ctx.font = font;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(str, x + w / 2, y + h / 2, w - 8);
  };

  // Centered consignment / route id
  text(title, edge, bandPadTop / 2, W - edge * 2, titleH, "bold 26px Arial, sans-serif");

  const x0 = edge;
  const y0 = bandH + gap;

  box(x0, y0, cornerW, headH1 + headH2, "#ffffff");

  [0, 1].forEach((d) => {
    const x = x0 + cornerW + d * 2 * cellW;
    box(x, y0, 2 * cellW, headH1, "#ffffff");
    text(dollies[d].number, x, y0, 2 * cellW, headH1, "bold 24px Arial, sans-serif");
  });

  ["A", "B", "C", "D"].forEach((l, i) => {
    const x = x0 + cornerW + i * cellW;
    box(x, y0 + headH1, cellW, headH2, "#ffffff");
    text(l, x, y0 + headH1, cellW, headH2, "bold 22px Arial, sans-serif");
  });

  const yRows = y0 + headH1 + headH2;
  DOLLY_ROWS.forEach((row, r) => {
    box(x0, yRows + r * 2 * rowH, rownumW, 2 * rowH, "#ffffff");
    text(String(row), x0, yRows + r * 2 * rowH, rownumW, 2 * rowH, "bold 28px Arial, sans-serif");

    DOLLY_LEVELS.forEach((level, li) => {
      const y = yRows + (r * 2 + li) * rowH;
      const fill = level === "A" ? "#d9d9d9" : "#ffffff";

      box(x0 + rownumW, y, levelW, rowH, fill);
      text(level, x0 + rownumW, y, levelW, rowH, "bold 14px Arial, sans-serif");

      [0, 1, 2, 3].forEach((col) => {
        const d = Math.floor(col / 2);
        const key = `${col % 2}-${row}-${level}`;
        const x = x0 + cornerW + col * cellW;
        box(x, y, cellW, rowH, fill);
        text(dollies[d].cells[key] || "", x, y, cellW, rowH, "bold 21px Arial, sans-serif");
      });
    });
  });

  return canvas;
};

/* ---------- Excel export (layout built in code, matches Consolidation.xlsx) ---------- */

const XL_TITLE_LEFT =
  "Dolly original (Cancellé) / Chariot vide à reconstruire (Spoke)";
const XL_TITLE_RIGHT =
  "Dolly livré (Bacs ajoutés) / Chariots à déconstruire (Arrivage du CFC)";
const XL_GRAY = "FFD9D9D9";
const XL_TYPE = {
  chill: { text: "Chariot Réfrigéré", fill: "FFB4C6E7" },
  ambient: { text: "Chariot Ambiant", fill: "FFFFC000" },
};

const BLOCK_STEP = 19; // rows from one block's top to the next block's top
const FIRST_BLOCK_TOP = 3;

const newWorkbookSheet = (wb, name) => {
  const ws = wb.addWorksheet(name, {
    views: [{ zoomScale: 55 }],
    pageSetup: {
      orientation: "landscape",
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
    },
  });
  for (let c = 1; c <= 22; c += 1) {
    ws.getColumn(c).width = c === 11 || c === 22 ? 12.29 : 11.43;
  }
  return ws;
};

// Styles every cell in the range, merges it, then writes the value
const createBox = (ws) => {
  const solid = (argb) => ({
    type: "pattern",
    pattern: "solid",
    fgColor: { argb },
  });
  const line = (style) => ({ style, color: { argb: "FF000000" } });
  const borderOf = (style) => ({
    top: line(style),
    left: line(style),
    bottom: line(style),
    right: line(style),
  });

  return (r1, c1, r2, c2, o = {}) => {
    for (let r = r1; r <= r2; r += 1) {
      for (let c = c1; c <= c2; c += 1) {
        const cell = ws.getCell(r, c);
        if (!o.noBorder) cell.border = borderOf(o.medium ? "medium" : "thin");
        if (o.fill) cell.fill = solid(o.fill);
        cell.font = { name: "Calibri", size: o.size || 11, bold: true };
        cell.alignment = {
          horizontal: "center",
          vertical: "middle",
          shrinkToFit: Boolean(o.shrink),
        };
      }
    }
    if (r1 !== r2 || c1 !== c2) ws.mergeCells(r1, c1, r2, c2);
    if (o.value !== undefined && o.value !== null && o.value !== "") {
      ws.getCell(r1, c1).value = o.value;
    }
  };
};

// sec = { consId, type, dollies } or null (blank half)
const drawHalf = (ws, box, t, c0, titleText, titleFill, sec, defaultType) => {
  const dollies = sec ? sec.dollies : emptyDollies();
  const typeInfo = XL_TYPE[sec ? sec.type : defaultType] || XL_TYPE.ambient;
  const on = (v) => (sec ? v : undefined);

  const routeRow = t + 2;
  const labelRow = t + 3;
  const dxRow = t + 4;
  const letterRow = t + 5;
  const dataStart = t + 7;

  box(t, c0, t + 1, c0 + 9, {
    value: titleText,
    fill: titleFill,
    size: 20,
    noBorder: true,
    shrink: true,
  });

  box(routeRow, c0, routeRow, c0 + 1, {
    value: "# Route",
    size: 18,
    medium: true,
  });
  box(routeRow, c0 + 2, routeRow, c0 + 9, {
    value: on(sec && sec.consId),
    size: 26,
    shrink: true,
  });

  box(labelRow, c0, labelRow, c0 + 1, {
    value: "# Chariot",
    size: 18,
    medium: true,
  });

  [0, 1].forEach((d) => {
    const cs = c0 + 2 + d * 4;
    box(labelRow, cs, labelRow, cs + 3, {
      value: typeInfo.text,
      fill: typeInfo.fill,
      size: 26,
      shrink: true,
    });
    box(dxRow, cs, dxRow, cs + 3, {
      value: on(dollies[d].number),
      size: 26,
      shrink: true,
    });
  });

  box(dxRow, c0, dxRow + 2, c0 + 1, { medium: true });

  ["A", "B", "C", "D"].forEach((l, k) => {
    box(letterRow, c0 + 2 + k * 2, letterRow + 1, c0 + 3 + k * 2, {
      value: l,
      size: 24,
    });
  });

  DOLLY_ROWS.forEach((row, i) => {
    const r = dataStart + i * 2;
    box(r, c0, r + 1, c0, { value: row, size: 28, medium: true });
    box(r, c0 + 1, r, c0 + 1, { value: "B", size: 12 });
    box(r + 1, c0 + 1, r + 1, c0 + 1, { value: "A", size: 12, fill: XL_GRAY });

    [0, 1, 2, 3].forEach((col) => {
      const d = Math.floor(col / 2);
      const cs = c0 + 2 + col * 2;
      const keyB = `${col % 2}-${row}-B`;
      const keyA = `${col % 2}-${row}-A`;
      box(r, cs, r, cs + 1, {
        value: on(dollies[d].cells[keyB]),
        size: 18,
        shrink: true,
      });
      box(r + 1, cs, r + 1, cs + 1, {
        value: on(dollies[d].cells[keyA]),
        size: 18,
        fill: XL_GRAY,
        shrink: true,
      });
    });
  });
};

// One block = left (From) + right (To) side by side, 17 rows tall
const drawBlock = (ws, box, t, leftSec, rightSec, defaultType) => {
  drawHalf(ws, box, t, 1, XL_TITLE_LEFT, "FF92D050", leftSec, defaultType);
  drawHalf(ws, box, t, 12, XL_TITLE_RIGHT, "FFFFFF00", rightSec, defaultType);

  const heights = [15, 15, 33.75, 33.75, 33.75, 15, 15];
  heights.forEach((h, i) => {
    ws.getRow(t + i).height = h;
  });
  for (let i = 7; i <= 16; i += 1) ws.getRow(t + i).height = 24;
  ws.getRow(t + 17).height = 12;
  ws.getRow(t + 18).height = 12;
};

const downloadWorkbook = async (wb, filename) => {
  const out = await wb.xlsx.writeBuffer();
  const blob = new Blob([out], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
};

// Export for one section (dialog button).
// role "from" -> left half, "to" -> right half. chill -> top block, ambient -> bottom block.
const exportDolliesExcel = async (title, consId, dollies, type, role) => {
  const wb = new ExcelJS.Workbook();
  const ws = newWorkbookSheet(
    wb,
    consId.replace(/[\\/?*[\]:]/g, "-").slice(0, 31) || "Route"
  );
  const box = createBox(ws);
  const sec = { consId, type, dollies };

  [
    ["chill", FIRST_BLOCK_TOP],
    ["ambient", FIRST_BLOCK_TOP + BLOCK_STEP],
  ].forEach(([blockType, t]) => {
    const match = type === blockType;
    drawBlock(
      ws,
      box,
      t,
      match && role === "from" ? sec : null,
      match && role !== "from" ? sec : null,
      blockType
    );
  });

  await downloadWorkbook(wb, `dollies_${safeName(title)}.xlsx`);
};

// Export every route: one sheet per route, one block per From -> To pair
const exportAllRoutes = async (routes, dollyData) => {
  const wb = new ExcelJS.Workbook();

  const toSec = (item) =>
    item
      ? {
          consId: item.consignmentId,
          type: item.type,
          dollies:
            dollyData[sectionKey(item.consignmentId, item.type)] ||
            emptyDollies(),
        }
      : null;

  routes.forEach((route) => {
    const ws = newWorkbookSheet(wb, `Route ${route.id}`);
    const box = createBox(ws);
    let k = 0;
    const blockCount = route.subRoutes.reduce(
      (n, sr) => n + Math.max(1, sr.tos.length),
      0
    );

    route.subRoutes.forEach((sr) => {
      const fromSec = toSec(sr.from);
      const tos = sr.tos.length ? sr.tos : [null];

      tos.forEach((to) => {
        const t = FIRST_BLOCK_TOP + BLOCK_STEP * k;
        const toSection = toSec(to);
        const defaultType = fromSec
          ? fromSec.type
          : toSection
          ? toSection.type
          : "chill";

        drawBlock(ws, box, t, fromSec, toSection, defaultType);

        if (k < blockCount - 1 && typeof ws.getRow(t + 18).addPageBreak === "function") {
          ws.getRow(t + 18).addPageBreak();
        }
        k += 1;
      });
    });
  });

  const date = new Date().toISOString().slice(0, 10);
  await downloadWorkbook(wb, `Consolidation_routes_${date}.xlsx`);
};

const removeSectionFromRoutes = (routes, consId, type) =>
  routes.map((r) => ({
    ...r,
    subRoutes: r.subRoutes.map((sr) => ({
      ...sr,
      from:
        sr.from && sr.from.consignmentId === consId && sr.from.type === type
          ? null
          : sr.from,
      tos: sr.tos.filter(
        (t) => !(t.consignmentId === consId && t.type === type)
      ),
    })),
  }));

const updateSubRoute = (routes, routeId, subRouteId, fn) =>
  routes.map((route) =>
    route.id !== routeId
      ? route
      : {
          ...route,
          subRoutes: route.subRoutes.map((sr) =>
            sr.id !== subRouteId ? sr : fn(sr)
          ),
        }
  );

const buildConsignmentsAndSections = (data) => {
  const consMap = {};
  const sectionsByShipment = {};

  data.forEach((row, idx) => {
    const shipment = row["Shipment"] || "";
    const cons = row["Consignment"] || "";
    const key = `${shipment}::${cons}`;

    const ambientTotes = parseTotes(row["Completed Totes - Ambient"], {
      useDenominator: true,
    });
    const chillTotal =
      parseTotes(row["Completed Totes - Chilled"], { useDenominator: true }) +
      parseTotes(row["Completed Totes - Freezer"], { useDenominator: true });

    const summary = (consMap[key] ??= {
      id: key,
      shipment,
      consignment: cons,
      ambientTotes: 0,
      chillTotes: 0,
    });
    summary.ambientTotes += ambientTotes;
    summary.chillTotes += chillTotal;

    const sections = (sectionsByShipment[shipment] ??= []);
    if (ambientTotes > 0) {
      sections.push({
        sectionId: `${cons}_amb_${idx}`,
        consignment: cons,
        type: "ambient",
        totes: ambientTotes,
      });
    }
    if (chillTotal > 0) {
      sections.push({
        sectionId: `${cons}_chi_${idx}`,
        consignment: cons,
        type: "chill",
        totes: chillTotal,
      });
    }
  });

  return {
    consignmentSummaries: Object.values(consMap),
    sectionsByShipment,
  };
};

const generateConsolidationSuggestions = (sectionsByShipment, routesNeeded) => {
  if (routesNeeded <= 0) return [];

  const usedSectionIds = new Set();
  const allSections = Object.values(sectionsByShipment)
    .flat()
    .filter((s) => s.totes > 0)
    .map((s) => ({
      ...s,
      simulatedTotes: s.totes,
      id: s.sectionId,
      isSource: false,
    }))
    .sort((a, b) => a.totes - b.totes);

  const sources = allSections.slice(0, routesNeeded * 2);
  sources.forEach((s) => {
    s.isSource = true;
    usedSectionIds.add(s.id);
  });

  return sources.map((source) => {
    let remaining = source.totes;
    const moves = [];

    while (remaining > 0) {
      const candidates = allSections.filter(
        (s) =>
          !s.isSource &&
          !usedSectionIds.has(s.id) &&
          s.simulatedTotes < MAX_CAPACITY
      );

      if (candidates.length === 0) {
        moves.push({
          toConsignment: "NO AVAILABLE SECTION",
          toType: "N/A",
          qty: remaining,
        });
        break;
      }

      const space = (c) => MAX_CAPACITY - c.simulatedTotes;
      const fitAll = candidates.filter((c) => space(c) >= remaining);
      const target = fitAll.length
        ? fitAll.reduce((a, b) => (space(b) < space(a) ? b : a))
        : candidates.reduce((a, b) => (space(b) > space(a) ? b : a));

      const qty = Math.min(remaining, space(target));
      target.simulatedTotes += qty;
      moves.push({
        toConsignment: target.consignment,
        toType: target.type,
        qty,
        newTotal: target.simulatedTotes,
      });
      usedSectionIds.add(target.id);
      remaining -= qty;
    }

    return {
      sourceConsignment: source.consignment,
      sourceType: source.type,
      totalQty: source.totes,
      moves,
    };
  });
};

const SectionTag = ({ item, onRemove, onOpen, count, title }) => (
  <>
    <span
      className="section-link"
      onClick={onOpen}
      title="Click to record dollies and totes"
    >
      <strong>{item.totes}</strong> Totes - {item.consignmentId} ({item.type})
      {count > 0 && <span className="dolly-count">{count}</span>}
    </span>
    <button className="remove-btn" onClick={onRemove} title={title}>
      ✕
    </button>
  </>
);

const ToteCell = React.memo(
  ({ consignment, type, totes, used, onDragStart }) => (
    <td
      className={`tote ${getColorClass(totes)} ${used ? "assigned" : ""}`}
      draggable
      onDragStart={() => onDragStart(consignment, type, totes)}
      title={`Drag ${type} section to a route`}
      style={{ cursor: "grab" }}
    >
      {totes}
      {used && <span className="tick-mark">✓</span>}
    </td>
  )
);

const DollyDialog = ({
  title,
  consId,
  type,
  role,
  dollies,
  onChange,
  onClose,
}) => {
  const [msg, setMsg] = useState("");
  const bg = getSectionBg(type);

  const handlePasteList = (idx, e) => {
    e.preventDefault(); // keep the paste box empty
    const text = e.clipboardData.getData("text");
    const { cells, found, placed } = parseToteList(text);
    if (!found) {
      setMsg(`Dolly ${idx + 1}: no totes found in pasted text`);
      return;
    }
    onChange(idx, { cells });
    const skipped = found - placed;
    setMsg(
      `Dolly ${idx + 1}: ${placed} totes placed` +
        (skipped > 0 ? `, ${skipped} skipped (unknown position)` : "")
    );
  };

  const setCell = (idx, key, value) =>
    onChange(idx, { cells: { ...dollies[idx].cells, [key]: value } });

  const handleCopyImage = async () => {
    try {
      const canvas = renderDolliesCanvas(title, dollies, bg);
      const blob = await new Promise((resolve) =>
        canvas.toBlob(resolve, "image/png")
      );
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      setMsg("Image copied to clipboard");
    } catch {
      setMsg("Copy failed - this browser blocked clipboard access");
    }
  };

  const handleExportExcel = async () => {
    try {
      setMsg("Creating Excel file…");
      await exportDolliesExcel(title, consId, dollies, type, role);
      setMsg("Excel file exported");
    } catch (err) {
      setMsg(`Excel export failed: ${err.message}`);
    }
  };

  const dollyHead = (idx) => (
    <th colSpan={2}>
      <input
        className="dolly-number"
        placeholder={`Dolly ${idx + 1} - DX number`}
        value={dollies[idx].number}
        onChange={(e) => onChange(idx, { number: e.target.value })}
      />
      <textarea
        className="dolly-paste"
        placeholder="Paste DT list here"
        value=""
        onChange={() => {}}
        onPaste={(e) => handlePasteList(idx, e)}
      />
      <div className="dolly-head-meta">
        <span>
          {countTotes([dollies[idx]])} / {DOLLY_CAPACITY} totes
        </span>
        <button
          className="dolly-clear-btn"
          onClick={() => {
            onChange(idx, { number: "", cells: {} });
            setMsg("");
          }}
        >
          Clear dolly
        </button>
      </div>
    </th>
  );

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal modal-wide"
        style={{ background: bg }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="dolly-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h4
          id="dolly-dialog-title"
          className="modal-title"
          style={{ textAlign: "center", fontSize: "1.3rem" }}
        >
          {title}
        </h4>
        <p className="modal-hint" style={{ color: "#334155" }}>
          Type the DX number, then click the paste box and paste the DT list.
          Click Save on the main screen to share with other computers.
        </p>
        <p className="dolly-msg" style={{ color: "#065f46" }}>
          {msg}
        </p>

        <table className="dolly-table">
          <thead>
            <tr>
              <th colSpan={2} rowSpan={2} className="dolly-corner" />
              {dollyHead(0)}
              {dollyHead(1)}
            </tr>
            <tr>
              {["A", "B", "C", "D"].map((l) => (
                <th key={l} className="dolly-colhead">
                  {l}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {DOLLY_ROWS.flatMap((row) =>
              DOLLY_LEVELS.map((level) => (
                <tr
                  key={`${row}${level}`}
                  className={level === "A" ? "dolly-row-a" : ""}
                >
                  {level === "B" && (
                    <td rowSpan={2} className="dolly-rownum">
                      {row}
                    </td>
                  )}
                  <td className="dolly-level">{level}</td>
                  {[0, 1, 2, 3].map((col) => {
                    const d = Math.floor(col / 2);
                    const key = `${col % 2}-${row}-${level}`;
                    return (
                      <td key={col}>
                        <input
                          className="dolly-cell"
                          value={dollies[d].cells[key] || ""}
                          onChange={(e) => setCell(d, key, e.target.value)}
                        />
                      </td>
                    );
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>

        <div className="modal-actions" style={{ marginTop: 14 }}>
          <button className="btn btn-primary" onClick={handleCopyImage}>
            Copy image
          </button>
          <button className="btn btn-secondary" onClick={handleExportExcel}>
            Export Excel
          </button>
          <button className="btn btn-secondary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
};

const App = () => {
  const [consignments, setConsignments] = useState([]);
  const [suggestions, setSuggestions] = useState([]);
  const [routes, setRoutes] = useState([]);
  const [dollyData, setDollyData] = useState({});
  const [dollyTarget, setDollyTarget] = useState(null);
  const [draggedSection, setDraggedSection] = useState(null);
  const [routesNeeded, setRoutesNeeded] = useState(0);
  const [saveStatus, setSaveStatus] = useState("");
  const [showClearDialog, setShowClearDialog] = useState(false);
  const [syncState, setSyncState] = useState("loading"); // loading | slow | ready | error
  const [syncError, setSyncError] = useState("");
  const fileInputRef = useRef(null);

  // Live sync: load saved state on start and whenever another computer saves
  useEffect(() => {
    const slowTimer = setTimeout(() => {
      setSyncState((s) => (s === "loading" ? "slow" : s));
    }, 8000);

    const unsub = onSnapshot(
      STATE_DOC,
      (snap) => {
        if (snap.metadata.hasPendingWrites) return; // ignore our own writes
        try {
          const s = normalizeSavedState(snap.exists() ? snap.data() : {});
          setConsignments(s.consignments);
          setSuggestions(s.suggestions);
          setRoutes(s.routes);
          setRoutesNeeded(s.routesNeeded);
          setDollyData(s.dollyData);
          setDraggedSection(null);
          if (!snap.exists() && fileInputRef.current) {
            fileInputRef.current.value = "";
          }
          setSyncState("ready");
          setSyncError("");
        } catch (err) {
          setSyncState("error");
          setSyncError(err.message || "could not read saved data");
        }
      },
      (err) => {
        console.error(err);
        setSyncState("error");
        setSyncError(err.code || err.message || "unknown error");
        setSaveStatus("Sync error");
      }
    );

    return () => {
      clearTimeout(slowTimer);
      unsub();
    };
  }, []);

  useEffect(() => {
    if (!saveStatus || saveStatus === "Saving…" || saveStatus === "Exporting…")
      return;
    const t = setTimeout(() => setSaveStatus(""), 2500);
    return () => clearTimeout(t);
  }, [saveStatus]);

  const usedSections = useMemo(() => {
    const set = new Set();
    routes.forEach((route) =>
      route.subRoutes.forEach((sr) => {
        if (sr.from) set.add(sectionKey(sr.from.consignmentId, sr.from.type));
        sr.tos.forEach((t) => set.add(sectionKey(t.consignmentId, t.type)));
      })
    );
    return set;
  }, [routes]);

  const getToteCount = (id, type) =>
    countTotes(dollyData[sectionKey(id, type)]);

  const openDollies = (id, type, role) => setDollyTarget({ id, type, role });

  const updateDolly = (idx, patch) => {
    if (!dollyTarget) return;
    const key = sectionKey(dollyTarget.id, dollyTarget.type);
    setDollyData((prev) => {
      const current = prev[key] || emptyDollies();
      return {
        ...prev,
        [key]: current.map((d, i) => (i === idx ? { ...d, ...patch } : d)),
      };
    });
  };

  const clearEverything = async () => {
    setShowClearDialog(false);
    setConsignments([]);
    setSuggestions([]);
    setRoutes([]);
    setDollyData({});
    setDollyTarget(null);
    setDraggedSection(null);
    setRoutesNeeded(0);
    setSaveStatus("");
    if (fileInputRef.current) fileInputRef.current.value = "";
    try {
      await deleteDoc(STATE_DOC);
    } catch {
      setSaveStatus("Clear failed");
    }
  };

  const handleClear = () => {
    if (consignments.length > 0) setShowClearDialog(true);
    else clearEverything();
  };

  const handleSave = async () => {
    if (consignments.length === 0) return;
    setSaveStatus("Saving…");
    try {
      const state = JSON.parse(
        JSON.stringify({
          consignments,
          suggestions,
          routes,
          routesNeeded,
          dollyData,
        })
      );
      await setDoc(STATE_DOC, { ...state, savedAt: serverTimestamp() });
      setSaveStatus("Saved ✓");
    } catch {
      setSaveStatus("Save failed");
    }
  };

  const handleExportAll = async () => {
    if (routes.length === 0) return;
    setSaveStatus("Exporting…");
    try {
      await exportAllRoutes(routes, dollyData);
      setSaveStatus("Exported ✓");
    } catch (err) {
      console.error(err);
      setSaveStatus("Export failed");
    }
  };

  const handleClearRoutes = () => {
    setRoutes(makeRoutes(routesNeeded));
    setDollyData({});
    setDollyTarget(null);
    setDraggedSection(null);
    setSaveStatus("Cleared (not saved)");
  };

  const handleDragStart = useCallback((id, type, totes) => {
    setDraggedSection({ id, type, totes });
  }, []);

  const handleDragOver = (e) => e.preventDefault();

  const handleDrop = (routeId, subRouteId, role) => {
    if (!draggedSection) return;
    const { id, type, totes } = draggedSection;
    const item = { consignmentId: id, type, totes };

    setRoutes((prev) =>
      updateSubRoute(
        removeSectionFromRoutes(prev, id, type),
        routeId,
        subRouteId,
        (sr) =>
          role === "from"
            ? { ...sr, from: item }
            : { ...sr, tos: [...sr.tos, item] }
      )
    );
    setDraggedSection(null);
  };

  const handleRemoveFromSubRoute = (routeId, subRouteId, consId, type, role) => {
    setRoutes((prev) =>
      updateSubRoute(prev, routeId, subRouteId, (sr) =>
        role === "from"
          ? sr.from && sr.from.consignmentId === consId && sr.from.type === type
            ? { ...sr, from: null }
            : sr
          : {
              ...sr,
              tos: sr.tos.filter(
                (t) => !(t.consignmentId === consId && t.type === type)
              ),
            }
      )
    );
  };

  const handleFileChange = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      complete: (results) => {
        const data = results.data.filter(
          (r) => r["Consignment"] && r["Consignment"].trim() !== ""
        );
        const { consignmentSummaries, sectionsByShipment } =
          buildConsignmentsAndSections(data);

        const count = new Set(consignmentSummaries.map((c) => c.consignment))
          .size;
        const needed = Math.max(0, count - MAX_CONSIGNMENTS);

        setConsignments(consignmentSummaries);
        setSuggestions(
          generateConsolidationSuggestions(sectionsByShipment, needed)
        );
        setRoutes(makeRoutes(needed));
        setRoutesNeeded(needed);
        setDollyData({});
        setDollyTarget(null);
        setDraggedSection(null);
        setSaveStatus("Not saved yet");
      },
    });
  };

  const saveButton = (
    <button className="btn btn-small btn-primary" onClick={handleSave}>
      Save
    </button>
  );

  const statusLine = (() => {
    if (consignments.length > 0) return null;
    if (syncState === "loading") return "Loading saved data…";
    if (syncState === "slow")
      return "Still connecting to saved data… check your internet connection.";
    if (syncState === "error")
      return `Can't reach saved data (${syncError}). You can still upload a file, but Save won't work until this is fixed.`;
    return "No saved data yet. Upload a CSV file to begin.";
  })();

  return (
    <div className="app">
      <div className="app-inner">
        <header className="app-header">
          <h1>Consignment Consolidation Tool</h1>
          <p className="app-subtitle">
            Upload a CSV file to view consignment loads, consolidation suggestions, and routes.
          </p>
        </header>

        <div className="controls">
          <input
            type="file"
            accept=".csv"
            onChange={handleFileChange}
            ref={fileInputRef}
          />
          <button className="btn btn-secondary" onClick={handleClear}>
            Clear
          </button>
        </div>

        {statusLine && (
          <p
            className="app-subtitle"
            style={{
              textAlign: "center",
              flexShrink: 0,
              color: syncState === "error" ? "#b91c1c" : undefined,
            }}
          >
            {statusLine}
          </p>
        )}

        {consignments.length > 0 && (
          <div className="layout-row">
            <div className="card card-summary">
              <h3>Consignment Summary</h3>
              <table>
                <thead>
                  <tr>
                    <th>Shipment</th>
                    <th>Consignment</th>
                    <th>Ambient totes</th>
                    <th>Chill+Freezer totes</th>
                  </tr>
                </thead>
                <tbody>
                  {consignments.map((c) => {
                    const ambientUsed = usedSections.has(
                      sectionKey(c.consignment, "ambient")
                    );
                    const chillUsed = usedSections.has(
                      sectionKey(c.consignment, "chill")
                    );
                    return (
                      <tr key={c.id}>
                        <td>{c.shipment}</td>
                        <td className="consignment-cell">
                          {c.consignment}
                          {(ambientUsed || chillUsed) && (
                            <span className="assigned-badge">✓</span>
                          )}
                        </td>
                        <ToteCell
                          consignment={c.consignment}
                          type="ambient"
                          totes={c.ambientTotes}
                          used={ambientUsed}
                          onDragStart={handleDragStart}
                        />
                        <ToteCell
                          consignment={c.consignment}
                          type="chill"
                          totes={c.chillTotes}
                          used={chillUsed}
                          onDragStart={handleDragStart}
                        />
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="card card-right">
              <div className="right-columns">
                <div className="panel routes-panel">
                  <h3>
                    Routes{" "}
                    {routesNeeded > 0
                      ? `(needed: ${routesNeeded})`
                      : "(no consolidation routes needed)"}
                  </h3>
                  {routesNeeded === 0 ? (
                    <div className="grouping-row">
                      <p className="empty-text">
                        Total consignments ≤ 9. No additional consolidation routes are required.
                      </p>
                      <div className="grouping-actions">
                        {saveStatus && (
                          <span className="save-status">{saveStatus}</span>
                        )}
                        {saveButton}
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="grouping-row">
                        <p className="grouping-subtitle">
                          Each route has 2 sub‑routes. Drag one section into <strong>From</strong> and one or more into <strong>To</strong>.
                        </p>
                        <div className="grouping-actions">
                          {saveStatus && (
                            <span className="save-status">{saveStatus}</span>
                          )}
                          {saveButton}
                          <button
                            className="btn btn-small btn-secondary"
                            onClick={handleExportAll}
                          >
                            Export all
                          </button>
                          <button
                            className="btn btn-small btn-secondary"
                            onClick={handleClearRoutes}
                          >
                            Clear
                          </button>
                        </div>
                      </div>
                      <div className="routes-column">
                        {routes.map((route) => (
                          <div key={route.id} className="route-card">
                            <div className="route-header">Route {route.id}</div>
                            <div className="route-subroutes">
                              {route.subRoutes.map((sr) => (
                                <div key={sr.id} className="subroute-card">
                                  <div className="subroute-title">
                                    Sub‑route {sr.id}
                                  </div>
                                  <div className="from-to-row">
                                    <div
                                      className="subroute-slot from-slot"
                                      onDrop={() =>
                                        handleDrop(route.id, sr.id, "from")
                                      }
                                      onDragOver={handleDragOver}
                                    >
                                      <div className="slot-label">From</div>
                                      {sr.from ? (
                                        <div className="slot-item from">
                                          <SectionTag
                                            item={sr.from}
                                            title="Remove from"
                                            count={getToteCount(
                                              sr.from.consignmentId,
                                              sr.from.type
                                            )}
                                            onOpen={() =>
                                              openDollies(
                                                sr.from.consignmentId,
                                                sr.from.type,
                                                "from"
                                              )
                                            }
                                            onRemove={() =>
                                              handleRemoveFromSubRoute(
                                                route.id,
                                                sr.id,
                                                sr.from.consignmentId,
                                                sr.from.type,
                                                "from"
                                              )
                                            }
                                          />
                                        </div>
                                      ) : (
                                        <div className="slot-empty">
                                          Drop a section here
                                        </div>
                                      )}
                                    </div>

                                    <div className="from-to-arrow">─────&gt;</div>

                                    <div
                                      className="subroute-slot to-slot"
                                      onDrop={() =>
                                        handleDrop(route.id, sr.id, "to")
                                      }
                                      onDragOver={handleDragOver}
                                    >
                                      <div className="slot-label">To</div>
                                      {sr.tos.length === 0 ? (
                                        <div className="slot-empty">
                                          Drop sections here (multiple allowed)
                                        </div>
                                      ) : (
                                        <ul className="slot-list">
                                          {sr.tos.map((t, idx) => (
                                            <li
                                              key={`${t.consignmentId}-${t.type}-${idx}`}
                                              className={`slot-item ${t.type}`}
                                            >
                                              <SectionTag
                                                item={t}
                                                title="Remove to"
                                                count={getToteCount(
                                                  t.consignmentId,
                                                  t.type
                                                )}
                                                onOpen={() =>
                                                  openDollies(
                                                    t.consignmentId,
                                                    t.type,
                                                    "to"
                                                  )
                                                }
                                                onRemove={() =>
                                                  handleRemoveFromSubRoute(
                                                    route.id,
                                                    sr.id,
                                                    t.consignmentId,
                                                    t.type,
                                                    "to"
                                                  )
                                                }
                                              />
                                            </li>
                                          ))}
                                        </ul>
                                      )}
                                    </div>
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </div>

                <div className="panel small-panel">
                  <h3>Consolidation Suggestions</h3>
                  {suggestions.length === 0 ? (
                    <p className="empty-text">No consolidation suggestions.</p>
                  ) : (
                    <table className="suggestion-table">
                      <thead>
                        <tr>
                          <th>Move From</th>
                          <th>To (Available Sections)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {suggestions.map((s, idx) => (
                          <tr key={idx}>
                            <td className="from-cell">
                              <div className="cons-name">{s.sourceConsignment}</div>
                              <div className="cons-meta">
                                {s.sourceType} • <strong>{s.totalQty}</strong> totes
                              </div>
                            </td>
                            <td className="to-cell">
                              {(s.moves || []).map((m, mIdx) => (
                                <div key={mIdx} className="move-item">
                                  <span className="arrow">↳</span>
                                  <span className="qty-badge">{m.qty}</span>
                                  <span>
                                    {" "}
                                    to <strong>{m.toConsignment}</strong> ({m.toType})
                                  </span>
                                </div>
                              ))}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {dollyTarget && (
        <DollyDialog
          key={sectionKey(dollyTarget.id, dollyTarget.type)}
          title={`${dollyTarget.id} (${dollyTarget.type})`}
          consId={dollyTarget.id}
          type={dollyTarget.type}
          role={dollyTarget.role}
          dollies={
            dollyData[sectionKey(dollyTarget.id, dollyTarget.type)] ||
            emptyDollies()
          }
          onChange={updateDolly}
          onClose={() => setDollyTarget(null)}
        />
      )}

      {showClearDialog && (
        <div
          className="modal-overlay"
          onClick={() => setShowClearDialog(false)}
        >
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="clear-dialog-title"
            onClick={(e) => e.stopPropagation()}
          >
            <h4 id="clear-dialog-title" className="modal-title">
              Clear everything?
            </h4>
            <p className="modal-text">
              This clears the consignments and work area, including the saved
              copy on all computers. This can't be undone.
            </p>
            <div className="modal-actions">
              <button
                className="btn btn-secondary"
                onClick={() => setShowClearDialog(false)}
                autoFocus
              >
                Cancel
              </button>
              <button className="btn btn-danger" onClick={clearEverything}>
                Clear everything
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// Shows a recovery screen instead of a blank page if something crashes
class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  render() {
    if (!this.state.error) return this.props.children;

    const resetSaved = async () => {
      try {
        await deleteDoc(STATE_DOC);
      } catch {
        /* ignore */
      }
      window.location.reload();
    };

    return (
      <div className="app">
        <div className="modal" style={{ maxWidth: 480 }}>
          <h4 className="modal-title">Something went wrong</h4>
          <p className="modal-text">
            {String(this.state.error.message || this.state.error)}
          </p>
          <div className="modal-actions">
            <button
              className="btn btn-secondary"
              onClick={() => window.location.reload()}
            >
              Reload
            </button>
            <button className="btn btn-danger" onClick={resetSaved}>
              Reset saved data
            </button>
          </div>
        </div>
      </div>
    );
  }
}

const Root = () => (
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
);

export default Root;
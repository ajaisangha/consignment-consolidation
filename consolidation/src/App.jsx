import Papa from "papaparse";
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

const emptyDollies = () => [
  { number: "", cells: {} },
  { number: "", cells: {} },
];

const countTotes = (dollies) =>
  (dollies || []).reduce(
    (n, d) => n + Object.values(d.cells || {}).filter(Boolean).length,
    0
  );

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

// Draws the dolly grid (title, DX numbers, totes only) onto a canvas.
// Paste boxes, tote counters and "Clear dolly" links are not drawn.
const renderDolliesCanvas = (title, dollies) => {
  const S = 2; // sharpness
  const pad = 16;
  const titleH = 40;
  const rownumW = 50;
  const levelW = 36;
  const cellW = 150;
  const headH1 = 44;
  const headH2 = 36;
  const rowH = 34;
  const cornerW = rownumW + levelW;

  const W = pad * 2 + cornerW + cellW * 4;
  const H = pad * 2 + titleH + headH1 + headH2 + rowH * 10;

  const canvas = document.createElement("canvas");
  canvas.width = W * S;
  canvas.height = H * S;
  const ctx = canvas.getContext("2d");
  ctx.scale(S, S);

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W, H);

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

  ctx.fillStyle = "#0f172a";
  ctx.font = "bold 18px Arial, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(title, pad, pad + titleH / 2);

  const x0 = pad;
  const y0 = pad + titleH;

  box(x0, y0, cornerW, headH1 + headH2, "#ffffff");

  [0, 1].forEach((d) => {
    const x = x0 + cornerW + d * 2 * cellW;
    box(x, y0, 2 * cellW, headH1, "#ffffff");
    text(dollies[d].number, x, y0, 2 * cellW, headH1, "bold 18px Arial, sans-serif");
  });

  ["A", "B", "C", "D"].forEach((l, i) => {
    const x = x0 + cornerW + i * cellW;
    box(x, y0 + headH1, cellW, headH2, "#ffffff");
    text(l, x, y0 + headH1, cellW, headH2, "bold 18px Arial, sans-serif");
  });

  const yRows = y0 + headH1 + headH2;
  DOLLY_ROWS.forEach((row, r) => {
    box(x0, yRows + r * 2 * rowH, rownumW, 2 * rowH, "#ffffff");
    text(String(row), x0, yRows + r * 2 * rowH, rownumW, 2 * rowH, "bold 22px Arial, sans-serif");

    DOLLY_LEVELS.forEach((level, li) => {
      const y = yRows + (r * 2 + li) * rowH;
      const fill = level === "A" ? "#d9d9d9" : "#ffffff";

      box(x0 + rownumW, y, levelW, rowH, fill);
      text(level, x0 + rownumW, y, levelW, rowH, "bold 12px Arial, sans-serif");

      [0, 1, 2, 3].forEach((col) => {
        const d = Math.floor(col / 2);
        const key = `${col % 2}-${row}-${level}`;
        const x = x0 + cornerW + col * cellW;
        box(x, y, cellW, rowH, fill);
        text(dollies[d].cells[key] || "", x, y, cellW, rowH, "13px Arial, sans-serif");
      });
    });
  });

  return canvas;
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

const DollyDialog = ({ title, dollies, onChange, onClose }) => {
  const [msg, setMsg] = useState("");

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
      const canvas = renderDolliesCanvas(title, dollies);
      const blob = await new Promise((resolve) =>
        canvas.toBlob(resolve, "image/png")
      );
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      setMsg("Image copied to clipboard");
    } catch {
      setMsg("Copy failed - this browser blocked clipboard access");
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
        role="dialog"
        aria-modal="true"
        aria-labelledby="dolly-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h4 id="dolly-dialog-title" className="modal-title">
          Dollies - {title}
        </h4>
        <p className="modal-hint">
          Type the DX number, then click the paste box and paste the DT list.
          Click Save on the main screen to share with other users.
        </p>
        <p className="dolly-msg">{msg}</p>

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
  const fileInputRef = useRef(null);

  // Live sync: load saved state on start and whenever another computer saves
  useEffect(() => {
    const unsub = onSnapshot(
      STATE_DOC,
      (snap) => {
        if (snap.metadata.hasPendingWrites) return; // ignore our own writes
        const d = snap.exists() ? snap.data() : {};
        setConsignments(d.consignments || []);
        setSuggestions(d.suggestions || []);
        setRoutes(d.routes || []);
        setRoutesNeeded(d.routesNeeded || 0);
        setDollyData(d.dollyData || {});
        setDraggedSection(null);
        if (!snap.exists() && fileInputRef.current) {
          fileInputRef.current.value = "";
        }
      },
      () => setSaveStatus("Sync error")
    );
    return unsub;
  }, []);

  useEffect(() => {
    if (!saveStatus || saveStatus === "Saving…") return;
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

  const openDollies = (id, type) => setDollyTarget({ id, type });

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
                                                sr.from.type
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
                                                    t.type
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
                              {s.moves.map((m, mIdx) => (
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
              This clears the consignments and work area, for all users. This can't be undone.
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

export default App;
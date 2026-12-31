/**
 * Attendance and leave tracker: backend for index.html.
 *
 * Run once on a new Sheet   : setupSheet
 * Run by hand or by trigger : runAutomatedChecks, scanDriveInbox, importHolidaysFromGmail,
 *                             reconcilePayslips, buildYearlyCalendar, healthCheck
 * Called by the web page    : getTrackerData, saveDays, changeHoliday, saveLeavePolicy
 */
const CONFIG = {
  YEAR: 2027,         // Set to the year you want to track (e.g. 2026, 2027)
  SPREADSHEET_ID: "", // Leave empty if this script is bound to the Sheet
  HOLIDAY_LABEL: "HolidayCalendar",
  PAYSLIP_LABEL: "Payslip",
  MAX_NOTE_LENGTH: 200,
  MONTH_NAMES: [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
  ],
  // Optional: paste your own Google Drive folder URLs or IDs for automated PDF import
  DRIVE_FOLDERS: {
    HOLIDAYS_URL_OR_ID: "PASTE_HOLIDAYS_FOLDER_LINK",
    PAYSLIPS_URL_OR_ID: "PASTE_PAYSLIPS_FOLDER_LINK",
    PROCESSED_URL_OR_ID: "PASTE_PROCESSED_FOLDER_LINK"
  }
};

const TAB = {
  CALENDAR: "Calendar",
  DASHBOARD: "Dashboard",
  HOLIDAYS: "Public Holidays",
  PAYSLIPS: "Payslip Reconciliation",
  OVERRIDES: "Holiday Overrides",
  CONFLICTS: "Holiday Conflicts"
};

const INVALID_DAY = "—";
const LEGACY_NOTES_KEY = "DAY_NOTES_MAP";
const LEAVE_META_KEY = "LEAVE_TYPES_META";
const POLICY_V2_KEY = "LEAVE_POLICY_V2";

const SYSTEM_CODES = new Set(["", "H", "W", "SA", "SU", "SA/SU", "—"]);
const RESERVED_CODES = new Set(["H", "W", "SA", "SU", "SA/SU", "P", "NONE", "—"]);

const DEFAULT_COLORS = {
  WFH: "#FBBF24",
  EL:  "#34D399",
  CL:  "#FB923C",
  SL:  "#E879F9",
  SD:  "#38BDF8",
  CO:  "#2DD4BF"
};
const EXTRA_PALETTE = ["#2DD4BF", "#FB7185", "#A3E635", "#A78BFA", "#F472B6", "#22D3EE", "#F59E0B", "#818CF8"];

const CELL_STYLES = {
  "H":   ["#fee2e2", "#991b1b"],
  "SA":  ["#e0e7ff", "#3730a3"],
  "SU":  ["#e0e7ff", "#3730a3"],
  "WFH": ["#fef3c7", "#92400e"],
  "EL":  ["#dcfce7", "#166534"],
  "CL":  ["#ffedd5", "#9a3412"],
  "SL":  ["#f3e8ff", "#6b21a8"],
  "SD":  ["#e0f2fe", "#075985"],
  "CO":  ["#ccfbf1", "#115e59"],
  "P":   ["#f0fdf4", "#166534"],
  "—":   ["#e5e7eb", "#9ca3af"]
};
const CUSTOM_CELL_STYLE = ["#ede9fe", "#5b21b6"];
const DEFAULT_STYLE = ["#ffffff", "#111827"];


/* ------------------------------------------------------------------ *
 *  Web page
 * ------------------------------------------------------------------ */

function doGet() {
  return HtmlService.createHtmlOutputFromFile("index")
    .setTitle("Chandra - Leave and calendar tracker")
    .addMetaTag("viewport", "width=device-width, initial-scale=1");
}

/** Everything the page needs, in one round trip. */
function getTrackerData() {
  const ctx = loadContext_();
  return buildPayload_(ctx);
}

/**
 * Logs, changes or clears days.
 * With editMode false this only ever fills empty working days: anything already
 * logged, and every holiday, is skipped and reported back.
 *
 * @param {{changes: {date: string, code: string, note?: string}[], editMode?: boolean}} req
 */
function saveDays(req) {
  const changes = req && Array.isArray(req.changes) ? req.changes : [];
  if (!changes.length) throw new Error("No days were selected.");
  const editMode = Boolean(req.editMode);

  return withLock_(() => {
    const ctx = loadContext_();
    const activeCodes = new Set(ctx.leaveTypes.map(t => t.code));
    const cells = [];
    const skipped = [];
    const touchedMonths = new Set();

    changes.forEach(change => {
      const date = String(change.date || "");
      const code = String(change.code || "").trim().toUpperCase();
      if (!isValidDateKey_(date)) throw new Error(`"${date}" is not a valid date.`);
      const base = baseCode_(code);
      if (code && !activeCodes.has(base) && base !== "P") {
        throw new Error(`"${code}" is not an active leave type in your Leave policy.`);
      }

      const { y, m, d } = splitDateKey_(date);
      if (y !== CONFIG.YEAR) {
        skipped.push({ date, reason: `outside ${CONFIG.YEAR}` });
        return;
      }

      const current = ctx.grid[m][d - 1];
      if (!editMode && (!code || current === "H" || isLoggedCode_(current))) {
        skipped.push({ date, reason: current === "H" ? "holiday" : `already logged as ${current || "working"}` });
        return;
      }

      const next = code || naturalCode_(date, ctx.holidays);
      const oldNote = ctx.notes[date] || "";
      const newNote = !code ? "" : change.note === undefined ? oldNote : cleanNote_(change.note);

      if (newNote !== oldNote) {
        if (newNote) ctx.notes[date] = newNote;
        else delete ctx.notes[date];
        touchedMonths.add(m);
      }
      ctx.grid[m][d - 1] = next;
      cells.push({ m, d, code: next, note: cellNote_(date, next, ctx) });
    });

    if (touchedMonths.size) writeNotes_(ctx, touchedMonths); // first: it can reject oversized notes
    writeCells_(ctx.calSheet, cells);

    return Object.assign(buildPayload_(ctx), { applied: cells.length, skipped });
  });
}

/**
 * Adds, moves or removes a holiday, or reverts an earlier change.
 * Only ADD is allowed with editMode false.
 *
 * @param {{op: string, date?: string, toDate?: string, name?: string, reason?: string,
 *          id?: string, editMode?: boolean}} req
 */
function changeHoliday(req) {
  const op = String((req && req.op) || "").toUpperCase();
  const date = String((req && req.date) || "");
  const toDate = String((req && req.toDate) || "");
  const name = String((req && req.name) || "").trim();
  const reason = cleanNote_(req && req.reason);

  if (!["ADD", "MOVE", "REMOVE", "REVERT"].includes(op)) throw new Error(`Unknown holiday change "${op}".`);
  if (op !== "ADD" && !req.editMode) throw new Error("Turn on Edit to move or remove a holiday.");
  if (op !== "REVERT") requireDateInYear_(date);
  if (op === "MOVE") {
    requireDateInYear_(toDate);
    if (date === toDate) throw new Error("Pick a different date to move the holiday to.");
  }
  if (op === "ADD" && !name) throw new Error("Give the holiday a name.");

  return withLock_(() => {
    const ctx = loadContext_();
    const before = ctx.holidays;
    const existing = before.get(date);
    let undo;

    if (op === "ADD") {
      if (existing) throw new Error(`${existing.name} is already on that date.`);
      const row = appendOverride_(ctx, "ADD", "", date, name, reason);
      undo = { op: "REVERT", id: row.id };

    } else if (op === "REVERT") {
      const row = ctx.overrides.find(o => o.id === String(req.id || ""));
      if (!row) throw new Error("That holiday change no longer exists.");
      deleteOverride_(ctx, row);
      undo = null;

    } else {
      if (!existing) throw new Error("There is no holiday on that date.");
      if (op === "MOVE") {
        if (before.has(toDate)) throw new Error(`${before.get(toDate).name} is already on that date.`);
        const row = appendOverride_(ctx, "MOVE", date, toDate, name || existing.name, reason || existing.reason);
        undo = { op: "REVERT", id: row.id };
      } else {
        const added = ctx.overrides.find(o => o.id === existing.overrideId && o.action === "ADD");
        const onList = ctx.baseHolidays.some(h => h.date === date);
        if (added && !onList) {
          // A holiday you added yourself: just take it back out.
          deleteOverride_(ctx, added);
          undo = { op: "ADD", date, name: existing.name, reason: existing.reason };
        } else {
          const row = appendOverride_(ctx, "REMOVE", date, "", existing.name, reason);
          undo = { op: "REVERT", id: row.id };
        }
      }
    }

    ctx.holidays = computeHolidays_(ctx.baseHolidays, ctx.overrides);
    const conflicts = syncHolidayCells_(ctx, before);
    return Object.assign(buildPayload_(ctx), { undo, conflicts });
  });
}

/**
 * Replaces the active leave/attendance policy list on the Dashboard tab.
 * Users can edit existing quotas, add any number of custom leave types, or delete inapplicable ones.
 *
 * @param {{leaveTypes: {code: string, label: string, carry?: number, grant?: number, color?: string, isLeave?: boolean}[]}} req
 */
function saveLeavePolicy(req) {
  const rawList = req && Array.isArray(req.leaveTypes) ? req.leaveTypes : [];
  if (!rawList.length) {
    throw new Error("Keep at least one leave or attendance type.");
  }

  const seen = new Set();
  const cleanList = rawList.map((item, idx) => {
    const code = String((item && item.code) || "").trim().toUpperCase();
    if (!/^[A-Z0-9]{1,5}$/.test(code)) {
      throw new Error(`Code "${code || "(blank)"}" must be 1 to 5 letters or numbers.`);
    }
    if (RESERVED_CODES.has(code)) {
      throw new Error(`"${code}" is reserved by the calendar. Pick a different code.`);
    }
    if (seen.has(code)) {
      throw new Error(`Duplicate leave code "${code}". Each leave type needs a unique code.`);
    }
    seen.add(code);

    const label = String((item && item.label) || "").replace(/\s+/g, " ").trim().slice(0, 40);
    if (!label) throw new Error(`Give leave code "${code}" a name.`);

    const carry = Number(item.carry === "" || item.carry === undefined || item.carry === null ? 0 : item.carry);
    const grant = Number(item.grant === "" || item.grant === undefined || item.grant === null ? 0 : item.grant);
    if (!Number.isFinite(carry) || carry < 0 || carry > 366) {
      throw new Error(`Carry forward for ${label} must be between 0 and 366.`);
    }
    if (!Number.isFinite(grant) || grant < 0 || grant > 366) {
      throw new Error(`Policy days for ${label} must be between 0 and 366.`);
    }

    const rawColor = String((item && item.color) || "").trim();
    const color = /^#[0-9a-fA-F]{6}$/.test(rawColor)
      ? rawColor.toUpperCase()
      : (DEFAULT_COLORS[code] || EXTRA_PALETTE[idx % EXTRA_PALETTE.length]);
    const isLeave = typeof item.isLeave === "boolean"
      ? item.isLeave
      : !["WFH", "CO", "SD"].includes(code);

    return {
      code,
      label,
      carry: Math.round(carry * 10) / 10,
      grant: Math.round(grant * 10) / 10,
      color,
      isLeave
    };
  });

  return withLock_(() => {
    const ss = getSpreadsheet_();
    writeLeavePolicy_(ss, cleanList);
    return buildPayload_(loadContext_());
  });
}

function writeLeavePolicy_(ss, leaveTypes) {
  const dash = requireSheet_(ss, TAB.DASHBOARD);
  const rows = leaveTypes.map((t, i) => {
    const r = i + 2;
    return [
      t.label,
      t.code,
      t.carry,
      t.grant,
      `=C${r}+D${r}`,
      `=COUNTIF(Calendar!B2:AF13,"${t.code}")+0.5*COUNTIF(Calendar!B2:AF13,"${t.code}-0.5")`,
      `=E${r}-F${r}`
    ];
  });
  rows.push(["Public Holidays", "H", "—", "—", "—", '=COUNTIF(Calendar!B2:AF13,"H")', "—"]);
  rows.push(["Weekends", "Sa/Su", "—", "—", "—", '=COUNTIF(Calendar!B2:AF13,"Sa")+COUNTIF(Calendar!B2:AF13,"Su")', "—"]);

  dash.getRange(1, 1, 1, 7)
    .setValues([["Type", "Code", "Carry", "Grant", "Total", "Used", "Remaining"]])
    .setFontWeight("bold").setBackground("#1f2937").setFontColor("#ffffff").setHorizontalAlignment("center");

  const prevLast = dash.getLastRow();
  dash.getRange(2, 1, rows.length, 7).setValues(rows).setVerticalAlignment("middle");
  dash.getRange(2, 2, rows.length, 6).setHorizontalAlignment("center");
  if (prevLast > rows.length + 1) {
    dash.getRange(rows.length + 2, 1, prevLast - rows.length - 1, 7).clearContent();
  }

  const meta = {};
  leaveTypes.forEach(t => { meta[t.code] = { color: t.color, isLeave: t.isLeave }; });
  const props = props_();
  props.setProperties({
    [LEAVE_META_KEY]: JSON.stringify(meta),
    [POLICY_V2_KEY]: "1"
  });

  // Keep Calendar sheet's Total Leaves column and dropdown validation aligned with active types
  const calSheet = ss.getSheetByName(TAB.CALENDAR);
  if (calSheet && calSheet.getLastRow() >= 13) {
    const leaveCodes = leaveTypes.filter(t => t.isLeave).map(t => t.code);
    const totalCol = [];
    for (let m = 0; m < 12; m++) {
      const r = m + 2;
      totalCol.push([leaveTotalFormula_(r, leaveCodes)]);
    }
    calSheet.getRange(2, 33, 12, 1).setValues(totalCol);
    calSheet.getRange(2, 2, 12, 31).setDataValidation(
      SpreadsheetApp.newDataValidation()
        .requireValueInList([...leaveTypes.map(t => t.code), "P", "H", "Sa", "Su"], true)
        .setAllowInvalid(true)
        .build()
    );
  }
}

function leaveTotalFormula_(rowNum, leaveCodes) {
  if (!leaveCodes.length) return "=0";
  const count = code => `COUNTIF(B${rowNum}:AF${rowNum},"${code}")`;
  return "=" + leaveCodes.map(count).join("+") +
    "+0.5*(" + leaveCodes.map(c => count(`${c}-0.5`)).join("+") + ")";
}


/* ------------------------------------------------------------------ *
 *  Reading the workbook
 * ------------------------------------------------------------------ */

function getSpreadsheet_() {
  return CONFIG.SPREADSHEET_ID
    ? SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID)
    : SpreadsheetApp.getActiveSpreadsheet();
}

function requireSheet_(ss, name) {
  const sheet = ss.getSheetByName(name);
  if (!sheet) throw new Error(`The "${name}" tab is missing from the spreadsheet.`);
  return sheet;
}

function props_() {
  return PropertiesService.getDocumentProperties() || PropertiesService.getScriptProperties();
}

/** One writer at a time, so a trigger and the page can't overwrite each other. */
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new Error("The sheet is busy. Try again in a few seconds.");
  try {
    const result = fn();
    SpreadsheetApp.flush(); // commit before the next writer gets in
    return result;
  } finally {
    lock.releaseLock();
  }
}

/** Reads each tab once. Everything after this works in memory. */
function loadContext_() {
  const ss = getSpreadsheet_();
  const tz = ss.getSpreadsheetTimeZone();
  const calSheet = requireSheet_(ss, TAB.CALENDAR);
  const properties = props_().getProperties();
  const baseHolidays = readBaseHolidays_(ss, tz);
  const overrides = readOverrides_(ss, tz);

  return {
    ss,
    tz,
    calSheet,
    properties,
    baseHolidays,
    overrides,
    holidays: computeHolidays_(baseHolidays, overrides),
    leaveTypes: readLeaveTypes_(ss, properties),
    grid: readGrid_(calSheet),
    notes: readNotes_(properties)
  };
}

/** Reads active leave/attendance types from the Dashboard tab + color/leave metadata. */
function readLeaveTypes_(ss, properties) {
  const meta = parseJsonObject_(properties[LEAVE_META_KEY]);
  const toNum = v => (v === "" || v === null || v === undefined || isNaN(Number(v)) ? null : Number(v));
  const list = [];
  const seen = new Set();

  requireSheet_(ss, TAB.DASHBOARD).getDataRange().getValues().slice(1).forEach((row, idx) => {
    const code = String(row[1] || "").trim().toUpperCase();
    if (!code || SYSTEM_CODES.has(code) || seen.has(code)) return;
    seen.add(code);
    const carryRaw = toNum(row[2]);
    const grantRaw = toNum(row[3]);
    const totalRaw = toNum(row[4]);
    const carry = carryRaw !== null ? Math.round(carryRaw * 10) / 10 : 0;
    const grant = grantRaw !== null ? Math.round(grantRaw * 10) / 10 : (totalRaw !== null ? Math.round(totalRaw * 10) / 10 : 0);
    const total = carryRaw !== null || grantRaw !== null
      ? Math.round((carry + grant) * 10) / 10
      : (totalRaw !== null ? Math.round(totalRaw * 10) / 10 : 0);
    const savedMeta = meta[code] || {};
    const color = /^#[0-9a-fA-F]{6}$/.test(String(savedMeta.color || ""))
      ? String(savedMeta.color).toUpperCase()
      : (DEFAULT_COLORS[code] || EXTRA_PALETTE[idx % EXTRA_PALETTE.length]);
    const isLeave = typeof savedMeta.isLeave === "boolean"
      ? savedMeta.isLeave
      : !["WFH", "CO", "SD"].includes(code);
    list.push({
      code,
      label: String(row[0] || code).trim(),
      carry,
      grant,
      total,
      color,
      isLeave
    });
  });

  return list;
}

/** 12 x 31 codes, tidied up. Old "W" cells become Sa or Su. */
function readGrid_(calSheet) {
  return calSheet.getRange(2, 2, 12, 31).getValues().map((row, m) =>
    row.map((value, i) => {
      const d = i + 1;
      if (d > daysInMonth_(m)) return INVALID_DAY;
      const text = String(value === null || value === undefined ? "" : value).trim();
      const upper = text.toUpperCase();
      if (upper === "W" || upper === "SA" || upper === "SU") return weekendCode_(m, d);
      return text === INVALID_DAY ? "" : upper;
    })
  );
}

function readBaseHolidays_(ss, tz) {
  const values = requireSheet_(ss, TAB.HOLIDAYS).getDataRange().getValues();
  const list = [];
  values.slice(1).forEach(row => {
    const date = toDateKey_(row[0], tz);
    const name = String(row[1] || "").trim();
    if (date && name) list.push({ date, name, reason: String(row[2] || "").trim() });
  });
  return list;
}

function readOverrides_(ss, tz) {
  const sheet = ss.getSheetByName(TAB.OVERRIDES);
  if (!sheet || sheet.getLastRow() < 2) return [];
  return sheet.getRange(2, 1, sheet.getLastRow() - 1, 6).getValues()
    .map((row, i) => ({
      row: i + 2,
      id: String(row[0] || `ROW-${i + 2}`).trim(),
      action: String(row[1] || "").trim().toUpperCase(),
      fromDate: toDateKey_(row[2], tz),
      toDate: toDateKey_(row[3], tz),
      name: String(row[4] || "").trim(),
      reason: String(row[5] || "").trim()
    }));
}

/** Replays the overrides on top of the official list. Returns Map(date -> holiday). */
function computeHolidays_(baseHolidays, overrides) {
  const map = new Map();
  baseHolidays.forEach(h => map.set(h.date, { name: h.name, reason: h.reason, source: "list" }));

  overrides.forEach(o => {
    if (o.action === "ADD") {
      const date = o.toDate || o.fromDate;
      if (date) map.set(date, { name: o.name || "Holiday", reason: o.reason, source: "added", overrideId: o.id });
    } else if (o.action === "MOVE") {
      const previous = map.get(o.fromDate);
      map.delete(o.fromDate);
      if (o.toDate) {
        map.set(o.toDate, {
          name: o.name || (previous ? previous.name : "Moved holiday"),
          reason: o.reason || (previous ? previous.reason : ""),
          source: "moved",
          movedFrom: o.fromDate,
          overrideId: o.id
        });
      }
    } else if (o.action === "REMOVE") {
      map.delete(o.fromDate || o.toDate);
    }
  });
  return map;
}

function buildPayload_(ctx) {
  const used = {};
  ctx.grid.forEach(row => row.forEach(code => {
    if (!isLoggedCode_(code)) return;
    const base = baseCode_(code);
    used[base] = (used[base] || 0) + (code === base ? 1 : 0.5);
  }));

  const stats = {};
  const leaveTypes = ctx.leaveTypes.map(t => {
    const usedCount = Math.round((used[t.code] || 0) * 10) / 10;
    const entry = Object.assign({}, t, {
      used: usedCount,
      remaining: Math.round((t.total - usedCount) * 10) / 10
    });
    stats[t.code] = entry;
    return entry;
  });

  const holidays = Array.from(ctx.holidays, ([date, h]) => Object.assign({ date }, h))
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    year: CONFIG.YEAR,
    grid: ctx.grid,
    leaveTypes,
    stats,
    holidays,
    overrides: ctx.overrides
      .filter(o => ["ADD", "MOVE", "REMOVE"].includes(o.action))
      .map(({ id, action, fromDate, toDate, name }) => ({ id, action, fromDate, toDate, name })),
    dayNotes: ctx.notes,
    payslips: readPayslips_(ctx.ss)
  };
}

/** Leaves per payslip for this year, as { monthIndex: days }. */
function readPayslips_(ss) {
  const out = {};
  const sheet = ss.getSheetByName(TAB.PAYSLIPS);
  if (!sheet) return out;
  sheet.getDataRange().getValues().slice(1).forEach(row => {
    const m = monthIndex_(row[0]);
    if (m === null || Number(row[1]) !== CONFIG.YEAR) return;
    if (row[3] === "" || row[3] === null || isNaN(Number(row[3]))) return;
    out[m] = Number(row[3]);
  });
  return out;
}


/* ------------------------------------------------------------------ *
 *  Writing the workbook
 * ------------------------------------------------------------------ */

/** Writes changed cells only, grouping neighbours so a week is one write, not five. */
function writeCells_(calSheet, cells) {
  const sorted = cells.slice().sort((a, b) => a.m - b.m || a.d - b.d);
  let run = [];
  const flushRun = () => {
    if (!run.length) return;
    calSheet.getRange(run[0].m + 2, run[0].d + 1, 1, run.length)
      .setValues([run.map(c => c.code)])
      .setBackgrounds([run.map(c => styleFor_(c.code)[0])])
      .setFontColors([run.map(c => styleFor_(c.code)[1])])
      .setNotes([run.map(c => c.note)]);
    run = [];
  };
  sorted.forEach(cell => {
    const last = run[run.length - 1];
    if (last && last.m === cell.m && last.d === cell.d) {
      run[run.length - 1] = cell;
      return;
    }
    if (last && (last.m !== cell.m || last.d + 1 !== cell.d)) flushRun();
    run.push(cell);
  });
  flushRun();
}

function styleFor_(code) {
  const base = baseCode_(code).toUpperCase();
  if (!base) return DEFAULT_STYLE;
  return CELL_STYLES[base] || CUSTOM_CELL_STYLE;
}

/** The note shown on the cell inside Google Sheets. */
function cellNote_(date, code, ctx) {
  const holiday = ctx.holidays.get(date);
  if (isLoggedCode_(code)) {
    const own = ctx.notes[date] || "";
    if (!holiday) return own;
    return `${own ? own + "\n" : ""}Also a holiday: ${holiday.name}`;
  }
  if (!holiday) return "";
  return holiday.reason ? `${holiday.name}: ${holiday.reason}` : holiday.name;
}

/** Updates only the dates whose holiday changed. Logged days are kept and reported. */
function syncHolidayCells_(ctx, before) {
  const cells = [];
  const conflicts = [];
  const dates = new Set([...before.keys(), ...ctx.holidays.keys()]);

  dates.forEach(date => {
    const was = before.get(date);
    const now = ctx.holidays.get(date);
    if (was && now && was.name === now.name && was.reason === now.reason) return;
    const { y, m, d } = splitDateKey_(date);
    if (y !== CONFIG.YEAR) return;

    const current = ctx.grid[m][d - 1];
    const keep = isLoggedCode_(current);
    const code = keep ? current : naturalCode_(date, ctx.holidays);
    if (keep && now) conflicts.push({ date, name: now.name, code });
    ctx.grid[m][d - 1] = code;
    cells.push({ m, d, code, note: cellNote_(date, code, ctx) });
  });

  writeCells_(ctx.calSheet, cells);
  logConflicts_(ctx, conflicts);
  return conflicts;
}

function appendOverride_(ctx, action, fromDate, toDate, name, reason) {
  let sheet = ctx.ss.getSheetByName(TAB.OVERRIDES);
  if (!sheet) {
    sheet = createSheet_(ctx.ss, TAB.OVERRIDES,
      ["ID", "Action", "From Date", "To Date", "Holiday Name", "Reason", "Updated On"], "#f1f5f9");
  }
  const id = `OVR-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  sheet.appendRow([id, action, fromDate, toDate, name, reason, new Date()]);
  const row = { row: sheet.getLastRow(), id, action, fromDate, toDate, name, reason };
  ctx.overrides.push(row);
  return row;
}

function deleteOverride_(ctx, target) {
  ctx.ss.getSheetByName(TAB.OVERRIDES).deleteRow(target.row);
  ctx.overrides = ctx.overrides.filter(o => o !== target);
  ctx.overrides.forEach(o => { if (o.row > target.row) o.row--; });
}

/** Records each clash once, however many times the calendar is rebuilt. */
function logConflicts_(ctx, conflicts) {
  if (!conflicts.length) return;
  let sheet = ctx.ss.getSheetByName(TAB.CONFLICTS);
  if (!sheet) {
    sheet = createSheet_(ctx.ss, TAB.CONFLICTS,
      ["Date", "Holiday Name", "Logged Code", "Detected On"], "#fef2f2");
  }
  const key = (date, name, code) => [date, name, code].join("|");
  const seen = new Set(sheet.getDataRange().getValues().slice(1)
    .map(r => key(toDateKey_(r[0], ctx.tz), r[1], r[2])));
  const now = new Date();
  const rows = conflicts
    .filter(c => !seen.has(key(c.date, c.name, c.code)))
    .map(c => [c.date, c.name, c.code, now]);
  if (rows.length) sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, 4).setValues(rows);
}

function createSheet_(ss, name, headers, color) {
  const sheet = ss.insertSheet(name);
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight("bold").setBackground(color);
  sheet.setFrozenRows(1);
  return sheet;
}

/** Redraws the whole Calendar tab. Everything you logged stays where it is. */
function buildYearlyCalendar() {
  return withLock_(() => rebuildCalendar_());
}

function rebuildCalendar_() {
  const ctx = loadContext_();
  const { calSheet } = ctx;
  const leaveCodes = ctx.leaveTypes.filter(t => t.isLeave).map(t => t.code);
  const values = [], backgrounds = [], colors = [], notes = [], conflicts = [];

  ctx.grid.forEach((row, m) => {
    const codes = row.map((current, i) => {
      if (current === INVALID_DAY) return current;
      const date = dateKey_(CONFIG.YEAR, m, i + 1);
      if (!isLoggedCode_(current)) return naturalCode_(date, ctx.holidays);
      if (ctx.holidays.has(date)) conflicts.push({ date, name: ctx.holidays.get(date).name, code: current });
      return current;
    });
    const r = m + 2;
    const total = leaveTotalFormula_(r, leaveCodes);

    values.push([CONFIG.MONTH_NAMES[m], ...codes, total]);
    backgrounds.push(["#f3f4f6", ...codes.map(c => styleFor_(c)[0]), "#f9fafb"]);
    colors.push(["#111827", ...codes.map(c => styleFor_(c)[1]), "#111827"]);
    notes.push(["", ...codes.map((c, i) =>
      c === INVALID_DAY ? "" : cellNote_(dateKey_(CONFIG.YEAR, m, i + 1), c, ctx)), ""]);
  });

  const headers = ["Month"];
  for (let d = 1; d <= 31; d++) headers.push(d);
  headers.push("Total Leaves");
  calSheet.getRange(1, 1, 1, 33).setValues([headers])
    .setFontWeight("bold").setBackground("#1f2937").setFontColor("#ffffff").setHorizontalAlignment("center");

  calSheet.getRange(2, 1, 12, 33)
    .setValues(values).setBackgrounds(backgrounds).setFontColors(colors).setNotes(notes)
    .setHorizontalAlignment("center").setVerticalAlignment("middle");

  calSheet.getRange(2, 2, 12, 31).setDataValidation(
    SpreadsheetApp.newDataValidation()
      .requireValueInList([...ctx.leaveTypes.map(t => t.code), "P", "H", "Sa", "Su"], true)
      .setAllowInvalid(true)
      .build()
  );
  calSheet.setFrozenRows(1);
  calSheet.setFrozenColumns(1);

  // The Dashboard's weekend count was written for "W"; point it at Sa and Su.
  const dash = ctx.ss.getSheetByName(TAB.DASHBOARD);
  if (dash && dash.getLastRow() >= 2) {
    dash.getRange(2, 2, dash.getLastRow() - 1, 1).getValues().forEach((r, i) => {
      if (["W", "SA/SU"].includes(String(r[0] || "").trim().toUpperCase())) {
        dash.getRange(i + 2, 6).setFormula('=COUNTIF(Calendar!B2:AF13,"Sa")+COUNTIF(Calendar!B2:AF13,"Su")');
      }
    });
  }

  logConflicts_(ctx, conflicts);
  return { conflicts };
}


/* ------------------------------------------------------------------ *
 *  Day notes. One property per month: a single property holds at most
 *  9 KB, which a year of notes in one map would outgrow.
 * ------------------------------------------------------------------ */

function notesKey_(m) {
  return `DAY_NOTES_${CONFIG.YEAR}_${String(m + 1).padStart(2, "0")}`;
}

function readNotes_(properties) {
  const notes = parseJsonObject_(properties[LEGACY_NOTES_KEY]);
  for (let m = 0; m < 12; m++) Object.assign(notes, parseJsonObject_(properties[notesKey_(m)]));
  return notes;
}

function writeNotes_(ctx, months) {
  const migrating = LEGACY_NOTES_KEY in ctx.properties;
  const targets = migrating ? [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] : Array.from(months);
  const updates = {};

  targets.forEach(m => {
    const prefix = dateKey_(CONFIG.YEAR, m, 1).slice(0, 8);
    const monthNotes = {};
    Object.keys(ctx.notes).filter(k => k.startsWith(prefix)).sort().forEach(k => { monthNotes[k] = ctx.notes[k]; });
    const json = JSON.stringify(monthNotes);
    if (encodeURIComponent(json).replace(/%../g, "x").length > 8800) {
      throw new Error(`The notes for ${CONFIG.MONTH_NAMES[m]} are too long to save. Shorten one and try again.`);
    }
    updates[notesKey_(m)] = json;
  });

  const props = props_();
  props.setProperties(updates);
  if (migrating) props.deleteProperty(LEGACY_NOTES_KEY);
}

function cleanNote_(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/\s+/g, " ").trim().slice(0, CONFIG.MAX_NOTE_LENGTH);
}

function parseJsonObject_(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    console.warn(`Could not read saved notes: ${err.message}`);
    return {};
  }
}


/* ------------------------------------------------------------------ *
 *  Codes and dates. Dates travel as "yyyy-MM-dd" text throughout, so the
 *  script's time zone and the sheet's time zone can never disagree.
 * ------------------------------------------------------------------ */

function baseCode_(code) {
  return String(code || "").replace(/-0\.5$/, "");
}

function isLoggedCode_(code) {
  const base = baseCode_(code).toUpperCase();
  return Boolean(base) && !SYSTEM_CODES.has(base);
}

/** What a day is when nothing is logged on it. */
function naturalCode_(date, holidays) {
  if (holidays.has(date)) return "H";
  const { m, d } = splitDateKey_(date);
  return weekendCode_(m, d);
}

function weekendCode_(m, d) {
  const dow = new Date(CONFIG.YEAR, m, d).getDay();
  return dow === 6 ? "Sa" : dow === 0 ? "Su" : "";
}

function daysInMonth_(m) {
  return new Date(CONFIG.YEAR, m + 1, 0).getDate();
}

function dateKey_(y, m, d) {
  return `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function splitDateKey_(key) {
  const [y, m, d] = key.split("-").map(Number);
  return { y, m: m - 1, d };
}

function isValidDateKey_(key) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(key || ""))) return false;
  const { y, m, d } = splitDateKey_(key);
  const date = new Date(y, m, d);
  return date.getFullYear() === y && date.getMonth() === m && date.getDate() === d;
}

function requireDateInYear_(key) {
  if (!isValidDateKey_(key)) throw new Error("Pick a valid date.");
  if (splitDateKey_(key).y !== CONFIG.YEAR) throw new Error(`Pick a date in ${CONFIG.YEAR}.`);
}

/** A sheet cell (real date or text) as "yyyy-MM-dd", or "" if it isn't a date. */
function toDateKey_(value, tz) {
  if (value instanceof Date) {
    return isNaN(value.getTime()) ? "" : Utilities.formatDate(value, tz, "yyyy-MM-dd");
  }
  return parseDateText_(value) || "";
}

/**
 * Reads the date formats found in Word and Excel tables. Deliberately strict:
 * new Date("1") is 1 January 2001, which turned serial-number columns into dates.
 */
function parseDateText_(text) {
  const clean = String(text || "")
    .replace(/\b(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?\b\.?,?/gi, " ")
    .replace(/(\d)(?:st|nd|rd|th)\b/gi, "$1")
    .replace(/\bof\b/gi, " ")
    .replace(/[(),]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[-–]\s*|\s*[-–]$/g, "");
  if (!clean || clean.length > 25) return null;

  const build = (y, m, d) => {
    const year = y ? Number(y) + (String(y).length === 2 ? 2000 : 0) : CONFIG.YEAR;
    if (m === null) return null;
    const key = dateKey_(year, m, Number(d));
    return isValidDateKey_(key) ? key : null;
  };

  let hit = clean.match(/^(20\d{2})[-\/.](\d{1,2})[-\/.](\d{1,2})$/);
  if (hit) return build(hit[1], Number(hit[2]) - 1, hit[3]);

  hit = clean.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](20\d{2}|\d{2})$/);
  if (hit) return build(hit[3], Number(hit[2]) - 1, hit[1]);

  hit = clean.match(/^(\d{1,2})[-\/. ]*([a-z]{3,9})\.?(?:[-\/. ]*(20\d{2}|\d{2}))?$/i);
  if (hit) return build(hit[3], monthIndex_(hit[2]), hit[1]);

  hit = clean.match(/^([a-z]{3,9})\.?[-\/. ]*(\d{1,2})(?:[-\/. ]+(20\d{2}|\d{2}))?$/i);
  if (hit) return build(hit[3], monthIndex_(hit[1]), hit[2]);

  return null;
}

/** "Jan", "Sept" or "January" as 0..11, or null for any other word. */
function monthIndex_(text) {
  const word = String(text || "").trim().toLowerCase();
  if (word.length < 3) return null;
  if (word === "sept") return 8;
  const i = CONFIG.MONTH_NAMES.findIndex(name => {
    const full = name.toLowerCase();
    return word === full || word === full.slice(0, 3);
  });
  return i === -1 ? null : i;
}


/* ------------------------------------------------------------------ *
 *  PDFs: holiday list and payslips
 * ------------------------------------------------------------------ */

/** Point your time-driven trigger here. One failing step doesn't stop the others. */
function runAutomatedChecks() {
  const errors = [];
  [importHolidaysFromGmail, reconcilePayslips, scanDriveInbox].forEach(step => {
    try {
      step();
    } catch (err) {
      errors.push(`${step.name}: ${err.message}`);
    }
  });
  if (errors.length) throw new Error(errors.join("\n"));
}

function scanDriveInbox() {
  const { HOLIDAYS_URL_OR_ID, PAYSLIPS_URL_OR_ID, PROCESSED_URL_OR_ID } = CONFIG.DRIVE_FOLDERS;
  const processed = openFolder_(PROCESSED_URL_OR_ID, "Processed");
  if (!processed) throw new Error("Set CONFIG.DRIVE_FOLDERS.PROCESSED_URL_OR_ID first.");
  const errors = [];

  const eachPdf = (folder, handle) => {
    if (!folder) return;
    const files = folder.getFilesByType(MimeType.PDF);
    while (files.hasNext()) {
      const file = files.next();
      try {
        handle(file);
      } catch (err) {
        errors.push(`${file.getName()}: ${err.message}`);
      }
    }
  };

  // Holiday PDFs are imported together, then filed, so two PDFs don't overwrite each other.
  let holidayRows = [];
  const holidayFiles = [];
  eachPdf(openFolder_(HOLIDAYS_URL_OR_ID, "Holidays"), file => {
    const rows = extractHolidayRows_(file.getBlob());
    if (!rows.length) throw new Error(`no ${CONFIG.YEAR} holidays found, so the file was left in place`);
    holidayRows = holidayRows.concat(rows);
    holidayFiles.push(file);
  });
  if (holidayRows.length) {
    importHolidays_(holidayRows);
    holidayFiles.forEach(file => file.moveTo(processed));
  }

  eachPdf(openFolder_(PAYSLIPS_URL_OR_ID, "Payslips"), file => {
    savePayslipResult_(parsePayslip_(file.getBlob()), file.getName());
    file.moveTo(processed);
  });

  if (errors.length) throw new Error(errors.join("\n"));
}

function importHolidaysFromGmail() {
  let rows = [];
  eachUnreadPdf_(CONFIG.HOLIDAY_LABEL, att => { rows = rows.concat(extractHolidayRows_(att.copyBlob())); });
  if (rows.length) importHolidays_(rows);
}

function reconcilePayslips() {
  eachUnreadPdf_(CONFIG.PAYSLIP_LABEL, att => savePayslipResult_(parsePayslip_(att.copyBlob()), att.getName()));
}

function eachUnreadPdf_(label, handle) {
  GmailApp.search(`label:"${label}" is:unread`, 0, 50).forEach(thread => {
    thread.getMessages().filter(msg => msg.isUnread()).forEach(msg => {
      msg.getAttachments()
        .filter(att => att.getContentType() === "application/pdf" || /\.pdf$/i.test(att.getName()))
        .forEach(handle);
      msg.markRead(); // only reached if every attachment was read without an error
    });
  });
}

function openFolder_(urlOrId, label) {
  const text = String(urlOrId || "").trim();
  if (!text || text.startsWith("PASTE_")) return null;
  const match = text.match(/\/folders\/([\w-]+)/);
  const id = match ? match[1] : text;
  try {
    return DriveApp.getFolderById(id);
  } catch (err) {
    throw new Error(`Can't open the ${label} folder (${id}): ${err.message}`);
  }
}

/** Converts a PDF to a temporary Google Doc, reads it, and always bins the copy. */
function withPdfAsDoc_(pdfBlob, callback) {
  const temp = Drive.Files.create(
    { name: `temp_pdf_${Date.now()}`, mimeType: MimeType.GOOGLE_DOCS }, pdfBlob, { fields: "id" });
  if (!temp || !temp.id) throw new Error("Google Drive could not convert the PDF.");
  try {
    return callback(DocumentApp.openById(temp.id).getBody());
  } finally {
    try {
      Drive.Files.update({ trashed: true }, temp.id);
    } catch (err) {
      console.warn(`Could not bin the temporary document ${temp.id}: ${err.message}`);
    }
  }
}

function tableRows_(body) {
  const rows = [];
  body.getTables().forEach(table => {
    for (let r = 0; r < table.getNumRows(); r++) {
      const row = table.getRow(r);
      const cells = [];
      for (let c = 0; c < row.getNumCells(); c++) {
        cells.push(row.getCell(c).getText().replace(/\s+/g, " ").trim());
      }
      rows.push(cells);
    }
  });
  return rows;
}

function extractHolidayRows_(pdfBlob) {
  return withPdfAsDoc_(pdfBlob, body => findHolidays_(tableRows_(body)));
}

/** Picks { date, name } out of table rows, ignoring serial numbers and weekdays. */
function findHolidays_(rows) {
  const weekday = /^(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?$/i;
  const found = [];
  rows.forEach(cells => {
    const dateIndex = cells.findIndex(text => parseDateText_(text) !== null);
    if (dateIndex === -1) return;
    const date = parseDateText_(cells[dateIndex]);
    const name = cells.find((text, i) =>
      i !== dateIndex && /[a-z]{3}/i.test(text) && !weekday.test(text) && parseDateText_(text) === null);
    if (name && date.startsWith(`${CONFIG.YEAR}-`)) found.push({ date, name });
  });
  return found;
}

/** Replaces the official list, keeping your column C notes against their dates. */
function importHolidays_(rows) {
  withLock_(() => {
    const ss = getSpreadsheet_();
    const sheet = requireSheet_(ss, TAB.HOLIDAYS);
    const oldNotes = {};
    readBaseHolidays_(ss, ss.getSpreadsheetTimeZone()).forEach(h => {
      if (!/^placeholder/i.test(h.reason)) oldNotes[h.date] = h.reason;
    });

    const byDate = new Map();
    rows.forEach(h => byDate.set(h.date, h.name));
    const values = Array.from(byDate).sort((a, b) => a[0].localeCompare(b[0]))
      .map(([date, name]) => [date, name, oldNotes[date] || ""]);

    if (sheet.getLastRow() >= 2) sheet.getRange(2, 1, sheet.getLastRow() - 1, 3).clearContent();
    sheet.getRange(1, 1, 1, 3).setValues([["Date", "Holiday Name", "Notes"]]).setFontWeight("bold");
    sheet.getRange(2, 1, values.length, 1).setNumberFormat("yyyy-mm-dd");
    sheet.getRange(2, 1, values.length, 3).setValues(values);
    SpreadsheetApp.flush();
    rebuildCalendar_();
    console.log(`Imported ${values.length} holidays.`);
  });
}

function parsePayslip_(pdfBlob) {
  return withPdfAsDoc_(pdfBlob, body => readPayslip_(tableRows_(body), body.getText()));
}

/** Finds the leave count, month and year in a payslip's tables and text. */
function readPayslip_(rows, fullText) {
  // Most specific wording first. "\b" matters: plain "lop" also matches "Development".
  const labels = [
    /\bleaves?\s*(?:taken|availed|used|utili[sz]ed)\b|\b(?:taken|availed|used)\s*leaves?\b/i,
    /\blop\b|\bloss\s*of\s*pay\b/i,
    /\bleaves?\b(?!.*\b(?:balance|opening|closing|entitle|accrued|credited|encash))/i
  ];
  const toDays = text => {
    const hit = String(text).replace(/,/g, "").match(/\d+(?:\.\d+)?/);
    return hit && Number(hit[0]) <= 31 ? Number(hit[0]) : null; // above 31 is money, not days
  };

  let leaves = null;
  for (const label of labels) {
    for (const cells of rows) {
      const i = cells.findIndex(text => label.test(text));
      if (i === -1) continue;
      leaves = i + 1 < cells.length ? toDays(cells[i + 1]) : null;
      if (leaves !== null) break;
    }
    if (leaves === null) {
      const inText = fullText.match(new RegExp(`(?:${label.source})\\s*(?:days?)?\\s*[:\\-]?\\s*(\\d+(?:\\.\\d+)?)`, "i"));
      if (inText) leaves = toDays(inText[1]);
    }
    if (leaves !== null) break;
  }

  const month = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)[\\s,'-]*(20\\d{2})\\b";
  const hit = fullText.match(new RegExp(`(?:pay\\s*slip|salary\\s*slip|month|period)[^\\n]{0,40}?\\b${month}`, "i")) ||
    fullText.match(new RegExp(`\\b${month}`, "i"));

  return { leaves, month: hit ? monthIndex_(hit[1]) : null, year: hit ? Number(hit[2]) : null };
}

/** Compares a payslip with the calendar and updates that month's row. */
function savePayslipResult_(parsed, sourceName) {
  withLock_(() => {
    const ss = getSpreadsheet_();
    const sheet = requireSheet_(ss, TAB.PAYSLIPS);
    const now = new Date();

    if (parsed.leaves === null || parsed.month === null) {
      sheet.appendRow(["Unknown", "Unknown", "", "", "", `PARSE ERROR (${sourceName})`, now]);
      return;
    }

    const monthName = CONFIG.MONTH_NAMES[parsed.month];
    let row;
    if (parsed.year !== CONFIG.YEAR) {
      row = [monthName, parsed.year, "", parsed.leaves, "", `YEAR MISMATCH (Grid is ${CONFIG.YEAR})`, now];
    } else {
      const leaveCodes = readLeaveTypes_(ss, props_().getProperties()).filter(t => t.isLeave).map(t => t.code);
      const logged = readGrid_(requireSheet_(ss, TAB.CALENDAR))[parsed.month]
        .filter(code => leaveCodes.includes(baseCode_(code)))
        .reduce((sum, code) => sum + (code.endsWith("-0.5") ? 0.5 : 1), 0);
      const diff = logged - parsed.leaves;
      row = [monthName, parsed.year, logged, parsed.leaves, diff, Math.abs(diff) < 0.01 ? "OK" : "MISMATCH", now];
    }

    const index = sheet.getDataRange().getValues().findIndex((r, i) =>
      i > 0 && monthIndex_(r[0]) === parsed.month && Number(r[1]) === parsed.year);
    if (index === -1) sheet.appendRow(row);
    else sheet.getRange(index + 1, 1, 1, 7).setValues([row]);
    console.log(`Payslip ${monthName} ${parsed.year}: ${row[5]}`);
  });
}


/* ------------------------------------------------------------------ *
 *  First-time setup. Safe to run on a blank sheet (never overwrites
 *  existing tabs or logged days).
 * ------------------------------------------------------------------ */

function setupSheet() {
  return withLock_(() => {
    const ss = getSpreadsheet_();
    const created = [];

    // 1. Dashboard tab (edit Carry & Grant columns to match your company policy)
    if (!ss.getSheetByName(TAB.DASHBOARD)) {
      const dash = createSheet_(
        ss,
        TAB.DASHBOARD,
        ["Type", "Code", "Carry", "Grant", "Total", "Used", "Remaining"],
        "#1f2937"
      );
      dash.getRange(1, 1, 1, 7).setFontColor("#ffffff").setHorizontalAlignment("center");
      const rows = [
        ["Work From Home", "WFH", 0, 24, "=C2+D2", '=COUNTIF(Calendar!B2:AF13,"WFH")+0.5*COUNTIF(Calendar!B2:AF13,"WFH-0.5")', "=E2-F2"],
        ["Annual Leave", "EL", 0, 15, "=C3+D3", '=COUNTIF(Calendar!B2:AF13,"EL")+0.5*COUNTIF(Calendar!B2:AF13,"EL-0.5")', "=E3-F3"],
        ["Sick Leave", "SL", 0, 10, "=C4+D4", '=COUNTIF(Calendar!B2:AF13,"SL")+0.5*COUNTIF(Calendar!B2:AF13,"SL-0.5")', "=E4-F4"],
        ["Casual Leave", "CL", 0, 6, "=C5+D5", '=COUNTIF(Calendar!B2:AF13,"CL")+0.5*COUNTIF(Calendar!B2:AF13,"CL-0.5")', "=E5-F5"],
        ["Comp-Off", "CO", 0, 0, "=C6+D6", '=COUNTIF(Calendar!B2:AF13,"CO")+0.5*COUNTIF(Calendar!B2:AF13,"CO-0.5")', "=E6-F6"],
        ["Public Holidays", "H", "—", "—", "—", '=COUNTIF(Calendar!B2:AF13,"H")', "—"],
        ["Weekends", "Sa/Su", "—", "—", "—", '=COUNTIF(Calendar!B2:AF13,"Sa")+COUNTIF(Calendar!B2:AF13,"Su")', "—"]
      ];
      dash.getRange(2, 1, rows.length, 7).setValues(rows).setVerticalAlignment("middle");
      dash.getRange(2, 2, rows.length, 6).setHorizontalAlignment("center");
      dash.autoResizeColumns(1, 7);
      props_().setProperty(POLICY_V2_KEY, "1");
      created.push(TAB.DASHBOARD);
    }

    // 2. Calendar tab (populated by rebuildCalendar_ below)
    if (!ss.getSheetByName(TAB.CALENDAR)) {
      ss.insertSheet(TAB.CALENDAR);
      created.push(TAB.CALENDAR);
    }

    // 3. Public Holidays tab
    if (!ss.getSheetByName(TAB.HOLIDAYS)) {
      const hol = createSheet_(ss, TAB.HOLIDAYS, ["Date", "Holiday Name", "Notes"], "#f1f5f9");
      hol.getRange(2, 1, 1, 3).setValues([[`${CONFIG.YEAR}-01-01`, "New Year's Day", "Sample — edit or add your own holidays"]]);
      hol.getRange(2, 1, 1, 1).setNumberFormat("yyyy-mm-dd");
      hol.autoResizeColumns(1, 3);
      created.push(TAB.HOLIDAYS);
    }

    // 4. Payslip Reconciliation tab
    if (!ss.getSheetByName(TAB.PAYSLIPS)) {
      const pay = createSheet_(
        ss,
        TAB.PAYSLIPS,
        ["Month", "Year", "Calendar Leaves", "Payslip Leaves", "Difference", "Status", "Checked On"],
        "#f1f5f9"
      );
      pay.autoResizeColumns(1, 7);
      created.push(TAB.PAYSLIPS);
    }

    // Remove untouched default "Sheet1" if we created the tracker tabs
    const sheet1 = ss.getSheetByName("Sheet1");
    if (sheet1 && ss.getSheets().length > 1 && sheet1.getLastRow() === 0) {
      ss.deleteSheet(sheet1);
    }

    SpreadsheetApp.flush();
    rebuildCalendar_();
    console.log(
      created.length
        ? `Setup complete! Created tabs: ${created.join(", ")}. Built ${CONFIG.YEAR} calendar.`
        : `All required tabs already exist. Rebuilt ${CONFIG.YEAR} calendar.`
    );
  });
}


/* ------------------------------------------------------------------ *
 *  Setup check. Reads only; safe to run at any time.
 * ------------------------------------------------------------------ */

function healthCheck() {
  const check = (label, fn) => {
    try {
      const detail = fn();
      console.log(`OK    ${label}${detail ? ": " + detail : ""}`);
    } catch (err) {
      console.error(`FAIL  ${label}: ${err.message}`);
    }
  };
  const ss = getSpreadsheet_();
  [TAB.DASHBOARD, TAB.CALENDAR, TAB.HOLIDAYS, TAB.PAYSLIPS]
    .forEach(name => check(`${name} tab`, () => { requireSheet_(ss, name); }));
  check("Drive API service", () => {
    if (typeof Drive === "undefined") return "not enabled (only needed for optional PDF automation)";
    return "enabled";
  });
  Object.keys(CONFIG.DRIVE_FOLDERS).forEach(key =>
    check(key, () => {
      const folder = openFolder_(CONFIG.DRIVE_FOLDERS[key], key);
      return folder ? folder.getName() : "not configured (optional)";
    }));
  check("Calendar data", () => {
    const data = getTrackerData();
    return `${data.holidays.length} holidays, ` +
      Object.keys(data.stats).map(c => `${c} ${data.stats[c].used}/${data.stats[c].total}`).join(", ");
  });
}

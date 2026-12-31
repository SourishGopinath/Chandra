/**
 * Attendance and leave tracker: backend for index.html.
 *
 * Run once on a new Sheet   : setupSheet
 * Run by hand or by trigger : runAutomatedChecks, scanDriveInbox, importHolidaysFromGmail,
 *                             reconcilePayslips, buildYearlyCalendar, healthCheck
 * Called by the web page    : getTrackerData, saveDays, changeHoliday, setShutdownEarned,
 *                             saveLeavePolicy
 */
const CONFIG = {
  YEAR: 2027,
  SPREADSHEET_ID: "", // Leave empty if this script is bound to the Sheet
  HOLIDAY_LABEL: "HolidayCalendar",
  PAYSLIP_LABEL: "Payslip",
  LEAVE_CODES: ["EL", "SL", "CL", "OL"],                  // compared against the payslip
  USER_CODES: ["P", "WFH", "EL", "SL", "CL", "OL", "CO"], // codes you can log yourself
  DEFAULT_SHUTDOWN_EARNED: 6,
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

const CELL_STYLES = {
  "H":   ["#fee2e2", "#991b1b"],
  "SA":  ["#e0e7ff", "#3730a3"],
  "SU":  ["#e0e7ff", "#3730a3"],
  "WFH": ["#fef3c7", "#92400e"],
  "EL":  ["#dcfce7", "#166534"],
  "CL":  ["#f3e8ff", "#6b21a8"],
  "SL":  ["#f3e8ff", "#6b21a8"],
  "OL":  ["#ccfbf1", "#115e59"],
  "CO":  ["#e0f2fe", "#075985"],
  "P":   ["#f0fdf4", "#166534"],
  "—":   ["#e5e7eb", "#9ca3af"]
};
const DEFAULT_STYLE = ["#ffffff", "#111827"];
const POLICY_DEFAULTS = {
  WFH: "Work From Home",
  EL:  "Annual Leave",
  SL:  "Sick Leave",
  CL:  "Casual Leave",
  OL:  "Other Leave"
};
const POLICY_CODES = ["WFH", "EL", "SL", "CL", "OL"];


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
    const cells = [];
    const skipped = [];
    const touchedMonths = new Set();

    changes.forEach(change => {
      const date = String(change.date || "");
      const code = String(change.code || "").trim().toUpperCase();
      if (!isValidDateKey_(date)) throw new Error(`"${date}" is not a valid date.`);
      if (code && !isLoggedCode_(code)) throw new Error(`"${code}" is not a code this tracker uses.`);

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

/** Sets how many shutdown days you earned. Days used are counted from the calendar. */
function setShutdownEarned(earned) {
  const value = Number(earned);
  if (!Number.isFinite(value) || value < 0 || value > 366) {
    throw new Error("Shutdown days earned must be between 0 and 366.");
  }
  return withLock_(() => {
    props_().setProperty("SHUTDOWN_CO_EARNED", String(value));
    return buildPayload_(loadContext_());
  });
}

/**
 * Updates company leave policy allowances (carry forward + yearly grant) on the Dashboard tab
 * and optionally updates shutdown comp-off days earned.
 *
 * @param {{policies: {code: string, carry?: number, grant?: number, label?: string}[], shutdownEarned?: number}} req
 */
function saveLeavePolicy(req) {
  const list = req && Array.isArray(req.policies) ? req.policies : [];
  if (!list.length && (req === null || req === undefined || req.shutdownEarned === undefined)) {
    throw new Error("No policy changes provided.");
  }

  const parsedPolicies = list.map(item => {
    const code = String((item && item.code) || "").trim().toUpperCase();
    if (!POLICY_CODES.includes(code)) throw new Error(`Unsupported policy code "${code}".`);
    const carry = Number(item.carry === "" || item.carry === undefined || item.carry === null ? 0 : item.carry);
    const grant = Number(item.grant === "" || item.grant === undefined || item.grant === null ? 0 : item.grant);
    if (!Number.isFinite(carry) || carry < 0 || carry > 366) {
      throw new Error(`Carry forward for ${POLICY_DEFAULTS[code]} must be between 0 and 366.`);
    }
    if (!Number.isFinite(grant) || grant < 0 || grant > 366) {
      throw new Error(`Company policy grant for ${POLICY_DEFAULTS[code]} must be between 0 and 366.`);
    }
    const rawLabel = item.label === undefined || item.label === null ? "" : String(item.label).replace(/\s+/g, " ").trim().slice(0, 40);
    return {
      code,
      carry: Math.round(carry * 10) / 10,
      grant: Math.round(grant * 10) / 10,
      label: code === "OL" ? (rawLabel || POLICY_DEFAULTS.OL) : (rawLabel || "")
    };
  });

  let shutdownEarned = null;
  if (req && req.shutdownEarned !== undefined && req.shutdownEarned !== null && req.shutdownEarned !== "") {
    shutdownEarned = Number(req.shutdownEarned);
    if (!Number.isFinite(shutdownEarned) || shutdownEarned < 0 || shutdownEarned > 366) {
      throw new Error("Shutdown days earned must be between 0 and 366.");
    }
    shutdownEarned = Math.round(shutdownEarned * 10) / 10;
  }

  return withLock_(() => {
    const ss = getSpreadsheet_();
    const dash = requireSheet_(ss, TAB.DASHBOARD);
    const rows = dash.getDataRange().getValues();
    const rowByCode = {};
    rows.slice(1).forEach((row, i) => {
      const code = String(row[1] || "").trim().toUpperCase();
      if (code) rowByCode[code] = i + 2;
    });

    parsedPolicies.forEach(p => {
      const r = rowByCode[p.code];
      if (r) {
        if (p.label) dash.getRange(r, 1).setValue(p.label);
        dash.getRange(r, 3, 1, 3).setValues([[p.carry, p.grant, `=C${r}+D${r}`]]);
      } else if (p.carry > 0 || p.grant > 0 || (p.code === "OL" && p.label && p.label !== POLICY_DEFAULTS.OL)) {
        const nextRow = Math.max(2, dash.getLastRow() + 1);
        const label = p.label || POLICY_DEFAULTS[p.code];
        dash.getRange(nextRow, 1, 1, 7).setValues([[
          label,
          p.code,
          p.carry,
          p.grant,
          `=C${nextRow}+D${nextRow}`,
          `=COUNTIF(Calendar!B2:AF13,"${p.code}")+0.5*COUNTIF(Calendar!B2:AF13,"${p.code}-0.5")`,
          `=E${nextRow}-F${nextRow}`
        ]]).setVerticalAlignment("middle");
        dash.getRange(nextRow, 2, 1, 6).setHorizontalAlignment("center");
        rowByCode[p.code] = nextRow;
      }
    });

    if (shutdownEarned !== null) {
      props_().setProperty("SHUTDOWN_CO_EARNED", String(shutdownEarned));
    }

    return buildPayload_(loadContext_());
  });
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
    grid: readGrid_(calSheet),
    notes: readNotes_(properties)
  };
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

  // Allowances come from the Dashboard tab; used and left are counted here,
  // so the page never waits for the sheet's formulas to recalculate.
  const stats = {};
  const toNum = v => (v === "" || v === null || v === undefined || isNaN(Number(v)) ? null : Number(v));
  requireSheet_(ctx.ss, TAB.DASHBOARD).getDataRange().getValues().slice(1).forEach(row => {
    const code = String(row[1] || "").trim().toUpperCase();
    if (!POLICY_CODES.includes(code)) return;
    const carryRaw = toNum(row[2]);
    const grantRaw = toNum(row[3]);
    const totalRaw = toNum(row[4]);
    const carry = carryRaw !== null ? carryRaw : 0;
    const grant = grantRaw !== null ? grantRaw : (totalRaw !== null ? totalRaw : 0);
    const total = carryRaw !== null || grantRaw !== null ? Math.round((carry + grant) * 10) / 10 : (totalRaw !== null ? totalRaw : 0);
    const usedCount = Math.round((used[code] || 0) * 10) / 10;
    stats[code] = {
      label: String(row[0] || POLICY_DEFAULTS[code]).trim(),
      carry,
      grant,
      total,
      used: usedCount,
      remaining: Math.round((total - usedCount) * 10) / 10
    };
  });
  POLICY_CODES.forEach(code => {
    if (!stats[code]) {
      const usedCount = Math.round((used[code] || 0) * 10) / 10;
      stats[code] = {
        label: POLICY_DEFAULTS[code],
        carry: 0,
        grant: 0,
        total: 0,
        used: usedCount,
        remaining: Math.round((0 - usedCount) * 10) / 10
      };
    }
  });

  const earned = readEarned_(props_().getProperty("SHUTDOWN_CO_EARNED"));
  const holidays = Array.from(ctx.holidays, ([date, h]) => Object.assign({ date }, h))
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    year: CONFIG.YEAR,
    grid: ctx.grid,
    stats,
    compOff: { earned, redeemed: used.CO || 0, remaining: earned - (used.CO || 0) },
    holidays,
    overrides: ctx.overrides
      .filter(o => ["ADD", "MOVE", "REMOVE"].includes(o.action))
      .map(({ id, action, fromDate, toDate, name }) => ({ id, action, fromDate, toDate, name })),
    dayNotes: ctx.notes,
    payslips: readPayslips_(ctx.ss)
  };
}

function readEarned_(raw) {
  const value = raw === null || raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : CONFIG.DEFAULT_SHUTDOWN_EARNED;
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
  return CELL_STYLES[baseCode_(code).toUpperCase()] || DEFAULT_STYLE;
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
    const count = code => `COUNTIF(B${r}:AF${r},"${code}")`;
    const total = "=" + CONFIG.LEAVE_CODES.map(count).join("+") +
      "+0.5*(" + CONFIG.LEAVE_CODES.map(c => count(`${c}-0.5`)).join("+") + ")";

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
      .requireValueInList(["P", "WFH", "EL", "SL", "CL", "OL", "CO", "H", "Sa", "Su"], true)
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
  return CONFIG.USER_CODES.includes(baseCode_(code));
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
      const logged = readGrid_(requireSheet_(ss, TAB.CALENDAR))[parsed.month]
        .filter(code => CONFIG.LEAVE_CODES.includes(baseCode_(code)))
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
        ["Sick Leave", "SL", 0, 12, "=C4+D4", '=COUNTIF(Calendar!B2:AF13,"SL")+0.5*COUNTIF(Calendar!B2:AF13,"SL-0.5")', "=E4-F4"],
        ["Casual Leave", "CL", 0, 6, "=C5+D5", '=COUNTIF(Calendar!B2:AF13,"CL")+0.5*COUNTIF(Calendar!B2:AF13,"CL-0.5")', "=E5-F5"],
        ["Other Leave", "OL", 0, 0, "=C6+D6", '=COUNTIF(Calendar!B2:AF13,"OL")+0.5*COUNTIF(Calendar!B2:AF13,"OL-0.5")', "=E6-F6"],
        ["Public Holidays", "H", "—", "—", "—", '=COUNTIF(Calendar!B2:AF13,"H")', "—"],
        ["Weekends", "Sa/Su", "—", "—", "—", '=COUNTIF(Calendar!B2:AF13,"Sa")+COUNTIF(Calendar!B2:AF13,"Su")', "—"]
      ];
      dash.getRange(2, 1, rows.length, 7).setValues(rows).setVerticalAlignment("middle");
      dash.getRange(2, 2, rows.length, 6).setHorizontalAlignment("center");
      dash.autoResizeColumns(1, 7);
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

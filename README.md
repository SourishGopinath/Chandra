# Chandra — Leave & Calendar Tracker

A fast, minimalist, dark-themed annual attendance, WFH, leave, and holiday tracker built on **Google Sheets** and **Google Apps Script**.

Everything runs privately inside **your own Google account** — no servers to host, no subscriptions, and zero third-party data sharing.

---

## ✨ Features

- **Full-Year Responsive Calendar** — View all 12 months in a single no-scroll desktop layout, or switch seamlessly to month-by-month calendar cards on phones and tablets.
- **Gliding Cell Popovers** — Hover over any day (working days, logged leaves, holidays, weekends, or monthly leave totals) to inspect dates, statuses, reasons, and payslip match status right beneath the cell.
- **Accidental-Edit Protection (`Edit` Switch)** — Read-only by default so you can never accidentally clear a holiday or overwrite logged leave. Enforced both in the UI and on the Apps Script backend. Press **`E`** anytime to toggle Edit mode.
- **Instant Updates with Undo** — Changes appear immediately, save to Google Sheets in the background, and offer a one-click **Undo** toast.
- **Smart Leave Logger & Email Parser** — Paste a leave email you sent your manager (e.g., *"Taking annual leave from 14 Jan to 16 Jan for a family function"*) and Chandra automatically extracts the leave type, date range, and reason, skips weekends and holidays, and previews your remaining balance before saving.
- **Quick "Working from Home Today" Stamp** — Log today as WFH in a single click.
- **Holiday Manager & Conflict Safety** — Add, move, remove, or undo holiday overrides from the web app. If a holiday changes on a day where you already logged leave or WFH, your logged entry is preserved and flagged in a `Holiday Conflicts` tab.
- **Fully Flexible Organization Leave Policy** — Click **Leave policy** directly inside the web app to customize names, colours, carry-forward days, and yearly quotas for your company's policy. Add as many custom leave types as you want (e.g., Annual Shutdown, Comp-Off, Bereavement, Parental, Marriage, Wellness, Study, Floating), or **delete any field that doesn't apply** to your organization. Changes sync straight to your `Dashboard` and `Calendar` sheets.
- **Single-Row Dynamic Balance Cards** — Balance cards automatically resize to fit cleanly on a single desktop row without wrapping or causing scrolling as you add or remove leave types. Hover any card to highlight matching days across the entire year.
- **Half-Day Support** — Supports half-day codes (`EL-0.5`, `CL-0.5`, `SL-0.5`, `WFH-0.5`) both in sheet formulas and on the calendar.
- **Optional PDF & Gmail Automation** — Automatically import your company's Holiday List PDF and reconcile monthly Payslip PDFs via Google Drive folders or Gmail labels, showing a green/red verification dot beside each month's leave total.

---

## 👀 Try It First (No Google Account Needed)

Want to test the interface before setting anything up?

1. On this GitHub page, click the green **`<> Code`** button → **Download ZIP**.
2. Unzip the downloaded folder on your computer.
3. Double-click **`preview.html`** to open it in Chrome, Edge, or Safari.

`preview.html` runs completely offline with sample 2027 data inside your browser — nothing you click affects any real spreadsheet.

---

## 🚀 Beginner Setup Guide (5 Minutes, No Coding Required)

Follow these steps to create your own private copy of Chandra:

### Step 1: Download the Files
- Click the green **`<> Code`** button at the top of this repository and select **Download ZIP**, then extract the folder.
- *(Alternatively, open [`code.gs`](code.gs) and [`index.html`](index.html) directly on GitHub and use the **Copy raw file** button.)*

### Step 2: Create a Blank Google Sheet
1. Go to [sheets.new](https://sheets.new) to create a brand-new Google Sheet.
2. Rename it (for example, **`Chandra 2027 Tracker`**).
3. Click **Share** (top-right) and make sure General Access is set to **Restricted** so only you can view it.

### Step 3: Add the Code to Apps Script
1. In your Google Sheet menu, click **Extensions → Apps Script**.
2. You will see an editor with a file named `Code.gs`.
   - Select all existing text in `Code.gs` and delete it.
   - Open the downloaded **`code.gs`** file, copy everything, and paste it into Apps Script's `Code.gs`.
   - *(Optional)* Change `YEAR: 2027` near the top of `Code.gs` if you want to track a different year.
   - Click the **Save** icon (or press `Ctrl+S` / `Cmd+S`).
3. Now add the web page file:
   - In the left **Files** sidebar, click **`+`** → **HTML**.
   - Name it **`index`** *(all lowercase — Apps Script automatically creates `index.html`)*.
   - Select all placeholder HTML, delete it, and paste the entire contents of the downloaded **`index.html`**.
   - Click **Save** (`Ctrl+S` / `Cmd+S`).

### Step 4: Run the One-Click Sheet Setup
1. Open **`Code.gs`** in Apps Script.
2. In the top toolbar, change the function dropdown (next to **Debug**) to **`setupSheet`** and click **Run**.
3. **Grant permissions (one-time Google prompt):**
   - Click **Review permissions** → choose your Google account.
   - You will see a warning screen: *"Google hasn't verified this app"*. This is completely normal for personal Apps Script projects that you own yourself.
   - Click **Advanced** → **Go to [Your Project Name] (unsafe)** → **Allow**.
4. Wait a few seconds for `Execution completed` to appear in the log.
5. Switch back to your Google Sheet — you will now see four ready-to-use tabs:
   - **`Dashboard`** — Your leave allowances and automatic summary formulas.
   - **`Calendar`** — Your full-year color-coded grid.
   - **`Public Holidays`** — Your base holiday list.
   - **`Payslip Reconciliation`** — Optional monthly payslip check log.

### Step 5: Customize Your Leave Allowances & Holidays
1. **Set your company's leave policy right in the web app (after Step 6):** click **Leave policy** in the top bar to edit names, colours, carry-forward days, and yearly policy grants. You can **add unlimited custom leave types** (or pick from quick-add presets like Annual Shutdown, Comp-Off, Bereavement, Parental, Marriage, Wellness, or Study Leave) and **delete any field that doesn't apply** to your company. *(Everything stays synced with your `Dashboard` tab automatically.)*
2. Add your company's holidays in either of two ways:
   - Directly in the **`Public Holidays`** tab (`Date` in `yyyy-mm-dd` format, `Holiday Name`, optional `Notes`), then run **`buildYearlyCalendar`** once in Apps Script; **or**
   - From the web app itself using the **Holidays → Add a holiday** dialog (Step 6).

### Step 6: Deploy Your Private Web App
1. In Apps Script, click **Deploy → New deployment** (top-right).
2. Click the gear icon next to *Select type* and choose **Web app**.
3. Fill in these exact settings:
   - **Description:** `v1`
   - **Execute as:** **`Me`**
   - **Who has access:** **`Only myself`** *(Important — see Privacy & Security below!)*
4. Click **Deploy**.
5. Copy the **Web app URL** and bookmark it on your desktop browser and phone!

> **Updating later?** Whenever you edit `Code.gs` or `index.html`, save your changes and go to **Deploy → Manage deployments → Pencil icon (Edit) → Version: New version → Deploy**. Your bookmark URL stays the same.

---

## 🎨 Status Codes & Keyboard Shortcuts

| Code | Meaning | How to Log |
|---|---|---|
| *(blank)* | Working day | Default weekday |
| **`WFH`** | Work from home | Quick button, **Log leave**, or Edit mode |
| **`EL`** | Annual / Earned leave | **Log leave** or Edit mode |
| **`CL`** | Casual leave | **Log leave** or Edit mode |
| **`SL`** | Sick leave | **Log leave** or Edit mode |
| **`CO`** | Comp-Off | **Log leave** or Edit mode *(edit or remove in **Leave policy**)* |
| **Custom** | Any extra leave types you add (e.g., `SD` Annual Shutdown, `BL` Bereavement, `PL` Parental, `WL` Wellness) | Add, edit, or delete anytime in **Leave policy** |
| **`H`** | Public holiday | **Holidays** dialog, `Public Holidays` tab, or Holiday PDF import |
| **`Sa` / `Su`** | Weekend | Automatic |
| **`<CODE>-0.5`** | Half day (e.g., `EL-0.5`) | Enter directly in the `Calendar` sheet tab |

**Shortcuts**
- **`E`** — Toggle Edit mode on/off.
- **Arrow keys** — Navigate day cells on the calendar.
- **Right-click** *(Edit ON)* — Clear a logged day or remove a holiday.
- **`Delete` / `Backspace`** *(Edit ON)* — Clear the currently focused day.
- **`Esc`** — Close the active popover or dialog.

---

## ⚙️ Optional: Automated Holiday & Payslip PDF Import

You do **not** need this to use Chandra. If you want automatic PDF parsing from Google Drive or Gmail:

1. **Enable the Drive API Service:**
   - In Apps Script, click **`+`** next to **Services** (left sidebar).
   - Select **Drive API** (`v3`) and click **Add**.
2. **Create 3 Folders in Google Drive:**
   - e.g., `Chandra Holidays`, `Chandra Payslips`, and `Chandra Processed`.
   - Copy each folder's URL (or folder ID) and paste them into `CONFIG.DRIVE_FOLDERS` at the top of `Code.gs`.
3. **(Optional) Gmail Labels:**
   - Create Gmail labels named `HolidayCalendar` and `Payslip` (or rename `HOLIDAY_LABEL` / `PAYSLIP_LABEL` in `Code.gs`) and apply them to emails with PDF attachments.
4. **Verify Setup:**
   - Select **`healthCheck`** in Apps Script and click **Run** to verify all tabs, services, and folders are connected.
5. **Schedule Automatic Runs:**
   - In Apps Script, open **Triggers** (clock icon on the left) → **+ Add Trigger**.
   - Function: **`runAutomatedChecks`** · Event source: **Time-driven** · e.g., **Day timer** (once daily).

---

## 🔒 Privacy & Security

- **Always set Web App access to `Only myself`.** Because Apps Script web apps run as you (`Execute as: Me`), choosing *"Anyone"* or *"Anyone with Google account"* would allow anyone with the URL to view your leave notes and toggle Edit mode to modify your sheet.
- **Keep your Google Sheet set to `Restricted`.**
- You can verify your deployment is private by opening your Web App URL in an incognito/private browser window — it should prompt you to sign in to Google instead of showing your calendar.
- **Tip for multiple Google accounts:** If you are signed into several Google accounts in the same browser and see an access error, open the Web App URL in a browser profile signed into only the account that owns the Sheet.

---

## 📁 Repository Structure

```text
.
├── code.gs        # Google Apps Script backend (paste into Code.gs)
├── index.html     # Web app frontend (paste into index.html in Apps Script)
├── preview.html   # Offline standalone demo with mock data (open locally in any browser)
├── LICENSE        # MIT License
└── README.md      # Setup & usage documentation
```

---

## 🛠️ Troubleshooting

- **`The "Calendar" tab is missing from the spreadsheet.`** — Run **`setupSheet`** once from Apps Script (Step 4).
- **Web app still shows old changes after editing code** — Make sure you deployed a **New version** under **Deploy → Manage deployments → Edit**.
- **"Working from home today" button is disabled** — It is only enabled when today's date falls within `CONFIG.YEAR` and is an empty working day (not a weekend, holiday, or already logged).
- **Payslip or Holiday PDF wasn't parsed** — Scanned image PDFs without selectable text cannot be parsed automatically. Check the execution log in Apps Script or add holidays manually via the **Holidays** dialog.
- **Run diagnostics anytime** — Run **`healthCheck`** in Apps Script. It is read-only and prints the status of every tab, service, and folder.

---

## 📄 License

This project is licensed under the [MIT License](LICENSE). You are free to use, modify, and share it.

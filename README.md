# Live pH Monitoring

Continuous pH telemetry from a PH4502C probe on an ESP32, logged to a Google
Sheet and displayed on a Vercel-hosted dashboard.

```
PH4502C  ──10k──▶ GPIO34 ──20k──▶ GND        (divider, already built)
   │
ESP32  ──HTTPS──▶  Apps Script Web App  ──▶  Google Sheet   (the database)
                                              │
                        Vercel /api/* ────────┘
                              │
                        Dashboard (browser)
```

| Path | What it is |
|---|---|
| `firmware/ph_monitor/ph_monitor.ino` | ESP32 sketch — sampling, buffering, upload |
| `apps-script/Code.gs` | Ingest + read API. Paste into the Sheet's Apps Script editor |
| `dashboard/` | Next.js dashboard, deploys to Vercel as-is |

The calibration math and pinout in the sketch are **unchanged** from your tuned
build. Only the sampling filter and the networking are new.

---

## 1. Google Sheet + Apps Script

1. Create a Google Sheet, name it anything.
2. **Extensions ▸ Apps Script**. Delete the placeholder, paste in
   [apps-script/Code.gs](apps-script/Code.gs), save.
3. Set the script timezone to yours in `appsscript.json` (or Project Settings ▸
   Time zone). It defaults to `Asia/Kolkata`.
4. Select `setup` in the function dropdown and click **Run**. Authorise when
   prompted (it will warn the app is unverified — it is your own script, choose
   *Advanced ▸ Go to project*).
5. **View ▸ Logs** shows your `API_TOKEN`. Copy it.
6. **Deploy ▸ New deployment ▸ Web app**
   - Execute as: **Me**
   - Who has access: **Anyone**
7. Copy the `/exec` URL.

> **Every time you edit `Code.gs`, re-deploy** (Deploy ▸ Manage deployments ▸
> pencil ▸ Version: *New version* ▸ Deploy). The live URL keeps serving the old
> code otherwise. This is the single most common reason "it stopped working".

Quick check — paste in a browser, substituting your URL and token:

```
https://script.google.com/macros/s/.../exec?token=YOUR_TOKEN&ph=7.01&v=2.5&dev=test
```

You should get `{"ok":true,...}` and a new row in the sheet. Delete that test row.

## 2. ESP32

Credentials live in `firmware/ph_monitor/secrets.h`, which is **gitignored** so
the Wi-Fi password and API token never reach the repository. Create it from the
template:

```bash
cp firmware/ph_monitor/secrets.example.h firmware/ph_monitor/secrets.h
# then fill in WIFI_SSID, WIFI_PASSWORD, SHEET_URL, SHEET_TOKEN
```

Open [firmware/ph_monitor/ph_monitor.ino](firmware/ph_monitor/ph_monitor.ino)
in the Arduino IDE, board **ESP32 Dev Module**, and flash. The sketch will not
compile until `secrets.h` exists.

Open Serial Monitor at **115200**. You should see a sample line every 5 seconds
and an upload line every 60:

```
[upload] pH 6.528 +/- 0.0042  med 6.527  (6.52 - 6.53)  n=12  buffered=0
  -> HTTP 200  OK  {"ok":true,...}
```

### Timing, and why

| Setting | Value | Reason |
|---|---|---|
| Sample interval | 5 s | 21 raw ADC reads, trimmed mean — rejects mains hum and stirrer spikes |
| Upload interval | 60 s | 1,440 rows/day; ~43k rows a month, far inside Sheets' limits and the Apps Script daily runtime quota |
| Offline buffer | 480 readings | 8 hours of Wi-Fi outage replayed later with true NTP timestamps |
| Watchdog | 30 min | No successful upload in 30 min ⇒ reboot, so a multi-day run never dies silently |

For runs longer than ~2 months, raise `UPLOAD_INTERVAL_MS` to `300000` (5 min).
The probe is still sampled every 5 s either way — you only change how often the
aggregate is written.

Each row stores the **mean** pH for the minute plus the **min and max** seen
within it, so a fast transient is still visible in the data even though only one
row was written.

### Behaviour during an outage

Wi-Fi drops → the node keeps sampling and readings go into a RAM ring buffer →
when the link returns they are replayed in batches of 30 over GET, landing in
the sheet with their true timestamps and tagged `buffered` in the Source column.

Three things make this survive a real outage rather than just a blip:

- **Readings captured before NTP ever synced still get the right time.** Each one
  records its `millis()`, so once the clock arrives its true timestamp is
  recovered by subtraction — instead of a whole offline stretch collapsing onto
  the moment it happened to arrive.
- **Ten minutes offline re-initialises the radio**, not the chip. That clears a
  wedged Wi-Fi driver — the usual cause — without losing the buffer.
- **The reboot watchdog only fires when Wi-Fi is connected but uploads still
  fail.** A plain outage must never trigger it: a reboot would wipe the RAM
  buffer, destroying exactly the hours of readings the buffer exists to protect.

- **The buffer is mirrored to flash (LittleFS), so it survives a power cut.**
  It is rewritten every 3 buffered readings and after every replay batch, so an
  unexpected power loss exposes at most ~3 minutes of data. On boot the buffer
  is reloaded and replayed as soon as the link returns.

Uses the **default** partition scheme (1.4 MB filesystem) — nothing to change in
Tools. If you switch to a `No FS` scheme, persistence disables itself and says so
on the serial console; everything else keeps working.

### The one case that cannot be recovered

Readings captured **before NTP has ever synced** — a cold boot with no internet —
have no knowable absolute time. Their timestamps are held relative to `millis()`,
which is recovered correctly if Wi-Fi returns before the next reboot, but dies
with a power cut. Those readings are deliberately **not** persisted: a row with a
fabricated timestamp is worse for research than a missing row. The serial log
says how many were dropped for this reason.

If you need to survive that case too, add a DS3231 RTC module — that is the only
way to know the time without a network.

## 3. Dashboard on Vercel

```bash
cd dashboard
npm install
cp .env.example .env.local     # fill in APPS_SCRIPT_URL and APPS_SCRIPT_TOKEN
npm run dev                    # http://localhost:3000
```

Deploy:

```bash
npx vercel            # first run links the project
npx vercel --prod
```

Then add the same environment variables in **Vercel ▸ Project ▸ Settings ▸
Environment Variables** and redeploy. Set the **Root Directory** to `dashboard`
if you push the whole repo to Git and import it through the Vercel UI.

| Variable | Purpose |
|---|---|
| `APPS_SCRIPT_URL` | the `/exec` URL |
| `APPS_SCRIPT_TOKEN` | the `API_TOKEN` from `setup()` |
| `NEXT_PUBLIC_PH_TARGET_MIN` / `_MAX` | the green band drawn on the chart (default 6.5 / 7.5) |
| `NEXT_PUBLIC_PH_CRITICAL_MIN` / `_MAX` | beyond this the status badge goes red (default 6.0 / 8.0) |
| `NEXT_PUBLIC_STALE_AFTER_SECONDS` | silence longer than this shows "No signal" (default 180) |

The token is **server-side only** — it never has a `NEXT_PUBLIC_` prefix, so the
browser never sees it. Every call goes through `/api/readings` and `/api/export`
on Vercel, which also sidesteps the Apps Script redirect and CORS entirely.

### What it does

- Current pH as the headline number, with an in-range / drifting / out-of-range
  badge (icon **and** text, so it reads without colour).
- Mean, standard deviation, min and max over the selected window.
- pH-over-time chart with the target band drawn behind it, a hover crosshair, and
  a peak-preserving downsample so a spike never averages away.
- Range presets: 1 h, 6 h, 24 h, 7 d, 30 d, all.
- **Export CSV** — full resolution, not the downsampled series the chart draws.
- Table view for the same data without hovering.
- Light and dark themes, both hand-picked rather than auto-inverted.

Auto-refresh polls every 30 s and the Vercel route caches upstream responses for
20 s, so ten open dashboards still cost Apps Script one call per 20 s. That
matters — the free Apps Script quota is *daily runtime*, not request count.

---

## Quota notes for long runs

Uploads at 60 s ≈ 1,440 script executions/day, roughly 30–40 min of the 90
min/day consumer runtime quota. Dashboard polling adds to it. If you plan to
leave dashboards open all day *and* log at 60 s for weeks, move the upload
interval to 5 minutes — that drops ingest to ~290 executions/day.

If the live sheet passes ~100k rows it gets sluggish. `archiveOldRows()` in
`Code.gs` moves anything older than 30 days into a dated archive sheet; attach a
monthly time-driven trigger to it (Apps Script editor ▸ Triggers ▸ Add trigger).

## Troubleshooting

| Symptom | Cause |
|---|---|
| `HTTP 302` then FAIL | Deployment access is not "Anyone", or you re-deployed as a *new deployment* and are using the old URL |
| `{"ok":false,"error":"unauthorised"}` | `apiToken` in the sketch ≠ `API_TOKEN` in Script Properties |
| Rows appear with the wrong time | NTP was unreachable at boot; the sheet stamped arrival time. Check the Source column |
| pH pinned near 14 or negative | Probe floating or Po disconnected — the sheet rejects anything outside −2…16 |
| Dashboard says "did not return JSON" | Apps Script returned its HTML error page — usually an un-redeployed edit |

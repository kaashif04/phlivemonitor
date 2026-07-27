/**
 * Live pH Monitoring — Google Apps Script backend
 * ------------------------------------------------
 * Acts as both the ingest endpoint for the ESP32 and the read API for the
 * Vercel dashboard. The Google Sheet is the database.
 *
 * SETUP (once):
 *   1. Create a Google Sheet. Extensions > Apps Script. Paste this file in.
 *   2. Run `setup()` from the editor once (authorise when prompted). It creates
 *      the Readings sheet, headers, and generates your API token.
 *   3. Look at the execution log for the token, or open
 *      Project Settings > Script Properties to see API_TOKEN.
 *   4. Deploy > New deployment > Web app
 *        Execute as:     Me
 *        Who has access: Anyone
 *      Copy the /exec URL. That is your GOOGLE_SHEET_URL.
 *
 * IMPORTANT: after ANY edit to this file you must re-deploy
 * (Deploy > Manage deployments > pencil icon > Version: New version > Deploy)
 * or the live URL keeps serving the old code.
 */

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

var SHEET_NAME = 'Readings';

// One row = one aggregation window (default 60 s = 12 raw samples), carrying
// the statistics needed to defend the value rather than just the value. Nothing
// is lost by not storing the raw samples: mean, median, SD, min, max and n
// reconstruct the window's distribution for any downstream analysis, and SEM is
// derivable as SD/sqrt(n).
var HEADERS = [
  'Timestamp',      // A  real Date, spreadsheet timezone
  'ISO8601 (UTC)',  // B  string, unambiguous — use this one for analysis
  'pH mean',        // C  primary value: mean of the window
  'pH median',      // D  robust centre; diverges from mean when a spike occurred
  'pH SD',          // E  within-window standard deviation = the error bar
  'pH min',         // F  window extremes, so transients survive aggregation
  'pH max',         // G
  'Samples',        // H  n — how many raw samples the row is built from
  'Sensor V',       // I  reconstructed pre-divider voltage
  'ADC',            // J  filtered raw ADC count
  'Device',         // K  device id
  'RSSI',           // L  wifi signal, dBm
  'Uptime s',       // M  device uptime, seconds
  'Source',         // N  'live' or 'buffered' (replayed after an outage)
  'Quality'         // O  ok / noisy / sparse / rail — filter on this in analysis
];

// Guard rails: anything outside this is treated as a wiring/sensor fault and
// rejected rather than written, so one bad row cannot wreck the chart scale.
var PH_ABSOLUTE_MIN = -2;
var PH_ABSOLUTE_MAX = 16;

// Quality classification. These do not discard data — they label it, so a
// research analysis can filter on the Quality column instead of guessing.
var QUALITY_SD_LIMIT    = 0.10;  // pH units of scatter within one window
var QUALITY_MIN_SAMPLES = 3;     // fewer than this and the mean is not meaningful
var ADC_RAIL_LOW        = 200;   // near-rail ADC implies a floating/failed probe
var ADC_RAIL_HIGH       = 3900;

// Max rows returned to the dashboard in one series request (downsampled to fit).
var DEFAULT_SERIES_LIMIT = 600;
var MAX_SERIES_LIMIT = 5000;

// ---------------------------------------------------------------------------
// One-time setup
// ---------------------------------------------------------------------------

function setup() {
  var sheet = getSheet_();
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('API_TOKEN');

  if (!token) {
    token = Utilities.getUuid().replace(/-/g, '');
    props.setProperty('API_TOKEN', token);
  }

  Logger.log('Sheet ready: ' + sheet.getName());
  Logger.log('API_TOKEN = ' + token);
  Logger.log('Put this token in the ESP32 sketch and in the Vercel env vars.');
  return token;
}

/**
 * Wipes the Readings sheet and rewrites the headers. Run this ONCE before the
 * real run to clear test rows and pick up the current column layout.
 * It does not touch your API token.
 */
function resetSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_NAME);
  if (sheet) ss.deleteSheet(sheet);

  CacheService.getScriptCache().remove('latest');

  var fresh = getSheet_();
  Logger.log('Readings sheet reset. ' + HEADERS.length + ' columns, 0 data rows.');
  return fresh.getName();
}

/** Prints the token again if you lost it. */
function showToken() {
  var token = PropertiesService.getScriptProperties().getProperty('API_TOKEN');
  Logger.log(token ? ('API_TOKEN = ' + token) : 'No token yet — run setup().');
  return token;
}

// ---------------------------------------------------------------------------
// HTTP entry points
// ---------------------------------------------------------------------------

/**
 * GET handles both jobs:
 *   ingest    ?token=..&ph=7.02&v=2.51&adc=1510&dev=esp32-01
 *   read      ?token=..&action=series&hours=6
 *             ?token=..&action=latest
 *             ?token=..&action=csv&hours=24
 */
function doGet(e) {
  var params = (e && e.parameter) ? e.parameter : {};

  try {
    if (!isAuthorised_(params.token)) {
      return jsonOut_({ ok: false, error: 'unauthorised' });
    }

    var action = (params.action || '').toLowerCase();

    // No action + a pH value present == an ESP32 ingest call.
    if (!action && params.ph !== undefined) {
      return jsonOut_(ingestOne_(params, 'live'));
    }

    switch (action) {
      case 'batch':
        return jsonOut_(ingestBatch_(params));
      case 'latest':
        return jsonOut_({ ok: true, latest: readLatest_() });
      case 'series':
        return jsonOut_(readSeries_(params));
      case 'csv':
        return csvOut_(params);
      case 'ping':
        return jsonOut_({ ok: true, time: new Date().toISOString() });
      default:
        return jsonOut_({ ok: false, error: 'unknown action' });
    }
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err) });
  }
}

/**
 * POST is used for batch upload — the ESP32 replays readings it buffered while
 * offline. Body is JSON:
 *   { "token": "...", "device": "esp32-01",
 *     "readings": [ { "ph":7.01, "v":2.5, "adc":1510, "ts":1753660800 }, ... ] }
 */
function doPost(e) {
  try {
    var body = {};
    if (e && e.postData && e.postData.contents) {
      body = JSON.parse(e.postData.contents);
    }

    var token = body.token || (e && e.parameter ? e.parameter.token : null);
    if (!isAuthorised_(token)) {
      return jsonOut_({ ok: false, error: 'unauthorised' });
    }

    var readings = body.readings || [];
    if (!readings.length) return jsonOut_({ ok: false, error: 'no readings' });

    var rows = [];
    var rejected = 0;

    for (var i = 0; i < readings.length; i++) {
      var row = buildRow_(readings[i], body.device, readings[i].src || 'buffered');
      if (row) rows.push(row); else rejected++;
    }

    if (rows.length) {
      var sheet = getSheet_();
      sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, HEADERS.length)
           .setValues(rows);
      cacheLatest_(rows[rows.length - 1]);
    }

    return jsonOut_({ ok: true, written: rows.length, rejected: rejected });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err) });
  }
}

// ---------------------------------------------------------------------------
// Ingest
// ---------------------------------------------------------------------------

function ingestOne_(params, source) {
  var row = buildRow_({
    ph: params.ph,
    med: params.med,
    sd: params.sd,
    v: params.v,
    adc: params.adc,
    min: params.min,
    max: params.max,
    n: params.n,
    rssi: params.rssi,
    up: params.up,
    ts: params.ts
  }, params.dev, source);

  if (!row) return { ok: false, error: 'pH out of plausible range' };

  var sheet = getSheet_();
  sheet.appendRow(row);
  cacheLatest_(row);

  return { ok: true, ph: row[2], stored: row[1] };
}

/**
 * Compact batch ingest over GET — the ESP32's offline-replay path.
 *
 * POST cannot be used from the device. Apps Script answers a POST with a 302
 * whose target serves an HTML error page instead of the script output, so the
 * device can never read an ACK; it would then re-send the same batch every
 * upload cycle and duplicate rows without limit. GET returns JSON reliably,
 * so replay is packed into one query parameter instead.
 *
 *   ?action=batch&token=..&dev=esp32-01
 *     &b=ts,ph,med,sd,v,adc,min,max,n;ts,ph,med,sd,...
 *
 * At ~60 characters per reading, 30 readings per call stays far inside URL
 * length limits.
 */
function ingestBatch_(params) {
  var raw = params.b || '';
  if (!raw) return { ok: false, error: 'no batch' };

  var entries = raw.split(';');
  var rows = [];
  var rejected = 0;

  for (var i = 0; i < entries.length; i++) {
    if (!entries[i]) continue;

    var f = entries[i].split(',');
    var row = buildRow_({
      ts: f[0], ph: f[1], med: f[2], sd: f[3], v: f[4],
      adc: f[5], min: f[6], max: f[7], n: f[8]
    }, params.dev, 'buffered');

    if (row) rows.push(row); else rejected++;
  }

  if (rows.length) {
    var sheet = getSheet_();
    sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, HEADERS.length)
         .setValues(rows);
    // Deliberately no cacheLatest_ here: replayed rows are older than the live
    // reading that is already cached, so caching them would make the dashboard
    // show a stale pH as "current".
  }

  return { ok: true, written: rows.length, rejected: rejected };
}

/** Turns a loose reading object into a sheet row, or null if implausible. */
function buildRow_(r, device, source) {
  var ph = numOrNull_(r.ph);
  if (ph === null || ph < PH_ABSOLUTE_MIN || ph > PH_ABSOLUTE_MAX) return null;

  // Device sends unix seconds from NTP. Trust it only if it is sane
  // (after 2020 and not more than a day in the future), else stamp server-side.
  var when = new Date();
  var ts = numOrNull_(r.ts);
  if (ts !== null && ts > 1577836800 && ts < (when.getTime() / 1000) + 86400) {
    when = new Date(ts * 1000);
  }

  var sd  = numOrNull_(r.sd);
  var n   = numOrNull_(r.n);
  var adc = numOrNull_(r.adc);

  return [
    when,
    when.toISOString(),
    round_(ph, 3),
    round_(numOrNull_(r.med), 3),
    round_(sd, 4),
    round_(numOrNull_(r.min), 3),
    round_(numOrNull_(r.max), 3),
    n,
    round_(numOrNull_(r.v), 4),
    adc,
    device || r.dev || 'esp32',
    numOrNull_(r.rssi),
    numOrNull_(r.up),
    source || 'live',
    classifyQuality_(sd, n, adc)
  ];
}

/**
 * Labels a row's trustworthiness rather than discarding it. Order matters:
 * a railed ADC is the most serious finding, so it wins over noise.
 */
function classifyQuality_(sd, n, adc) {
  if (adc !== null && (adc <= ADC_RAIL_LOW || adc >= ADC_RAIL_HIGH)) return 'rail';
  if (n !== null && n < QUALITY_MIN_SAMPLES) return 'sparse';
  if (sd !== null && sd > QUALITY_SD_LIMIT) return 'noisy';
  return 'ok';
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

function readLatest_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('latest');
  if (hit) {
    try { return JSON.parse(hit); } catch (ignore) { /* fall through */ }
  }

  var sheet = getSheet_();
  var last = sheet.getLastRow();
  if (last < 2) return null;

  // NOT simply the last row. After an offline replay the tail of the sheet
  // holds backdated readings, so the last row can be older than the live one.
  // Scan the tail and pick the newest timestamp.
  var scan = Math.min(60, last - 1);
  var block = sheet.getRange(last - scan + 1, 1, scan, HEADERS.length).getValues();

  var best = null;
  var bestT = -Infinity;
  for (var i = 0; i < block.length; i++) {
    var when = block[i][0];
    if (!(when instanceof Date)) continue;
    if (typeof block[i][2] !== 'number') continue;
    if (when.getTime() > bestT) {
      bestT = when.getTime();
      best = block[i];
    }
  }
  if (!best) return null;

  var obj = rowToObject_(best);
  cache.put('latest', JSON.stringify(obj), 30);
  return obj;
}

function readSeries_(params) {
  var sheet = getSheet_();
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) {
    return { ok: true, points: [], stats: null, latest: null, total: 0 };
  }

  var hours = numOrNull_(params.hours);
  var limit = Math.min(numOrNull_(params.limit) || DEFAULT_SERIES_LIMIT, MAX_SERIES_LIMIT);

  var totalRows = lastRow - 1;

  // Rather than scanning the whole sheet, estimate how far back to read.
  // Readings land at a fixed cadence, so rows-per-hour is a good estimate; we
  // over-fetch by 50% and then filter precisely by timestamp.
  var startRow = 2;
  var numRows = totalRows;

  if (hours) {
    var estimate = estimateRowsPerHour_(sheet, lastRow);
    var want = Math.ceil(estimate * hours * 1.5) + 10;
    if (want < totalRows) {
      startRow = lastRow - want + 1;
      numRows = want;
    }
  }

  var values = sheet.getRange(startRow, 1, numRows, HEADERS.length).getValues();

  var cutoff = hours ? (Date.now() - hours * 3600 * 1000) : null;

  // If the estimate under-fetched, the oldest row we read is still inside the
  // window — meaning there is more history we have silently cut off. Re-read
  // the whole sheet in that case; correctness beats the optimisation.
  if (cutoff !== null && startRow > 2) {
    var oldest = values[0][0];
    if (oldest instanceof Date && oldest.getTime() > cutoff) {
      values = sheet.getRange(2, 1, totalRows, HEADERS.length).getValues();
    }
  }

  var points = [];

  for (var i = 0; i < values.length; i++) {
    var when = values[i][0];
    if (!(when instanceof Date)) continue;
    if (cutoff !== null && when.getTime() < cutoff) continue;

    var ph = values[i][2];
    if (typeof ph !== 'number') continue;

    points.push({
      t: when.getTime(),
      ph: ph,
      sd: typeof values[i][4] === 'number' ? values[i][4] : null,
      lo: typeof values[i][5] === 'number' ? values[i][5] : null,
      hi: typeof values[i][6] === 'number' ? values[i][6] : null,
      v: typeof values[i][8] === 'number' ? values[i][8] : null,
      q: values[i][14] ? String(values[i][14]) : 'ok'
    });
  }

  // Sheet row order is insertion order, which is NOT time order once an
  // offline replay has interleaved backdated rows. The chart and the
  // downsampler both assume ascending time, so sort before either runs.
  points.sort(function (a, b) { return a.t - b.t; });

  var stats = computeStats_(points);
  var sampled = downsample_(points, limit);

  return {
    ok: true,
    points: sampled,
    stats: stats,
    latest: readLatest_(),
    total: totalRows,
    windowCount: points.length,
    downsampled: sampled.length < points.length,
    generatedAt: new Date().toISOString()
  };
}

/**
 * Keeps peaks. Splits the range into `limit` buckets and emits the min and max
 * of each bucket in time order, so a spike never disappears into an average.
 */
function downsample_(points, limit) {
  if (points.length <= limit) return points;

  var buckets = Math.max(1, Math.floor(limit / 2));
  var size = points.length / buckets;
  var out = [];

  for (var b = 0; b < buckets; b++) {
    var from = Math.floor(b * size);
    var to = Math.min(points.length, Math.floor((b + 1) * size));
    if (to <= from) continue;

    var lo = points[from], hi = points[from];
    for (var i = from; i < to; i++) {
      if (points[i].ph < lo.ph) lo = points[i];
      if (points[i].ph > hi.ph) hi = points[i];
    }
    if (lo.t <= hi.t) {
      out.push(lo);
      if (hi !== lo) out.push(hi);
    } else {
      out.push(hi);
      if (hi !== lo) out.push(lo);
    }
  }

  // Always keep the true last reading so "now" is never a stale bucket.
  if (out[out.length - 1].t !== points[points.length - 1].t) {
    out.push(points[points.length - 1]);
  }
  return out;
}

function computeStats_(points) {
  if (!points.length) return null;

  var sum = 0, min = Infinity, max = -Infinity;
  for (var i = 0; i < points.length; i++) {
    var v = points[i].ph;
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  var mean = sum / points.length;

  var sq = 0;
  for (var j = 0; j < points.length; j++) {
    sq += Math.pow(points[j].ph - mean, 2);
  }

  // Two different scatters, and conflating them is a classic reporting error:
  //   stdev      — how much the process drifted across the window (signal)
  //   meanWithin — the probe's own within-minute scatter (measurement noise)
  // A stdev near meanWithin means nothing happened beyond sensor noise.
  var sdSum = 0, sdCount = 0;
  var quality = { ok: 0, noisy: 0, sparse: 0, rail: 0 };

  for (var k = 0; k < points.length; k++) {
    if (typeof points[k].sd === 'number') { sdSum += points[k].sd; sdCount++; }
    var q = points[k].q || 'ok';
    if (quality[q] === undefined) quality[q] = 0;
    quality[q]++;
  }

  return {
    count: points.length,
    mean: round_(mean, 3),
    min: round_(min, 3),
    max: round_(max, 3),
    stdev: round_(Math.sqrt(sq / points.length), 4),
    meanWithin: sdCount ? round_(sdSum / sdCount, 4) : null,
    quality: quality,
    usable: quality.ok,
    first: points[0].t,
    last: points[points.length - 1].t
  };
}

function csvOut_(params) {
  var sheet = getSheet_();
  var lastRow = sheet.getLastRow();

  var lines = [HEADERS.join(',')];

  if (lastRow >= 2) {
    var values = sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues();
    var hours = numOrNull_(params.hours);
    var cutoff = hours ? (Date.now() - hours * 3600 * 1000) : null;

    var kept = [];
    for (var i = 0; i < values.length; i++) {
      var when = values[i][0];
      if (cutoff !== null && when instanceof Date && when.getTime() < cutoff) continue;
      kept.push(values[i]);
    }

    // Chronological, not insertion order — replayed rows land out of sequence.
    kept.sort(function (a, b) {
      var ta = a[0] instanceof Date ? a[0].getTime() : 0;
      var tb = b[0] instanceof Date ? b[0].getTime() : 0;
      return ta - tb;
    });

    for (var j = 0; j < kept.length; j++) {
      lines.push(kept[j].map(csvCell_).join(','));
    }
  }

  return ContentService
    .createTextOutput(lines.join('\n'))
    .setMimeType(ContentService.MimeType.CSV);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_NAME);

  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
  }

  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS])
         .setFontWeight('bold').setBackground('#f0efec');
    sheet.setFrozenRows(1);
    sheet.getRange('A:A').setNumberFormat('yyyy-mm-dd hh:mm:ss');
    sheet.setColumnWidth(1, 160);
    sheet.setColumnWidth(2, 200);
  }

  return sheet;
}

function isAuthorised_(token) {
  var expected = PropertiesService.getScriptProperties().getProperty('API_TOKEN');
  if (!expected) return true;           // token not configured yet — allow, so setup is not a chicken-and-egg
  return token === expected;
}

function cacheLatest_(row) {
  try {
    CacheService.getScriptCache().put('latest', JSON.stringify(rowToObject_(row)), 30);
  } catch (ignore) { /* cache is best-effort */ }
}

function rowToObject_(values) {
  var when = values[0] instanceof Date ? values[0] : new Date(values[1]);
  return {
    t: when.getTime(),
    iso: values[1] ? String(values[1]) : when.toISOString(),
    ph: typeof values[2] === 'number' ? values[2] : null,
    median: values[3] === '' ? null : values[3],
    sd: values[4] === '' ? null : values[4],
    lo: values[5] === '' ? null : values[5],
    hi: values[6] === '' ? null : values[6],
    samples: values[7] === '' ? null : values[7],
    v: typeof values[8] === 'number' ? values[8] : null,
    adc: values[9] === '' ? null : values[9],
    device: values[10] ? String(values[10]) : null,
    rssi: values[11] === '' ? null : values[11],
    uptime: values[12] === '' ? null : values[12],
    source: values[13] ? String(values[13]) : 'live',
    quality: values[14] ? String(values[14]) : 'ok'
  };
}

/** Rows/hour from the gap between the last two readings — cheap and good enough. */
function estimateRowsPerHour_(sheet, lastRow) {
  if (lastRow < 4) return 60;
  var probe = sheet.getRange(lastRow - 2, 1, 3, 1).getValues();
  var a = probe[0][0], c = probe[2][0];
  if (!(a instanceof Date) || !(c instanceof Date)) return 60;
  var gapMs = (c.getTime() - a.getTime()) / 2;
  if (!gapMs || gapMs <= 0) return 60;
  return Math.max(1, 3600000 / gapMs);
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function csvCell_(value) {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return Utilities.formatDate(value, Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss');
  var s = String(value);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function numOrNull_(v) {
  if (v === null || v === undefined || v === '') return null;
  var n = Number(v);
  return isNaN(n) ? null : n;
}

function round_(v, places) {
  if (v === null || v === undefined || isNaN(v)) return null;
  var f = Math.pow(10, places);
  return Math.round(v * f) / f;
}

// ---------------------------------------------------------------------------
// Optional housekeeping — set a monthly time-driven trigger on archiveOldRows()
// if a run goes on long enough to make the live sheet slow (>100k rows).
// ---------------------------------------------------------------------------

function archiveOldRows() {
  var KEEP_DAYS = 30;
  var sheet = getSheet_();
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return;

  var cutoff = Date.now() - KEEP_DAYS * 86400000;
  var stamps = sheet.getRange(2, 1, lastRow - 1, 1).getValues();

  var cut = 0;
  for (var i = 0; i < stamps.length; i++) {
    if (stamps[i][0] instanceof Date && stamps[i][0].getTime() < cutoff) cut = i + 1;
    else break;
  }
  if (cut === 0) return;

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var name = 'Archive ' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  var archive = ss.getSheetByName(name) || ss.insertSheet(name);

  if (archive.getLastRow() === 0) {
    archive.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
  }

  var block = sheet.getRange(2, 1, cut, HEADERS.length).getValues();
  archive.getRange(archive.getLastRow() + 1, 1, block.length, HEADERS.length).setValues(block);
  sheet.deleteRows(2, cut);

  Logger.log('Archived ' + cut + ' rows to ' + name);
}

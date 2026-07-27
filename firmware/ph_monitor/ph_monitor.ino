/* =========================================================================
 *  Live pH Monitoring — ESP32 node
 *  PH4502C  ->  10k/20k divider  ->  GPIO34  ->  Google Sheets (Apps Script)
 *
 *  Built for multi-day unattended runs (MEC / DEC continuous logging):
 *    - samples continuously, uploads one aggregated point per minute
 *    - survives Wi-Fi dropouts by buffering readings in RAM and replaying them
 *      with their original NTP timestamps once the link comes back
 *    - self-reboots if the uplink stays dead, so a run never silently ends
 *
 *  THE CALIBRATION MATH AND PINOUT BELOW ARE UNCHANGED FROM THE TUNED BUILD.
 *  Only the sampling filter (trimmed mean instead of plain mean) and the
 *  networking are new — neither touches the voltage or pH formulas.
 *
 *  Board: "ESP32 Dev Module"   Core: arduino-esp32 2.x or 3.x
 * ========================================================================= */

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <LittleFS.h>
#include <time.h>

// ---------------------------------------------------------------------------
// 1. CREDENTIALS
//
// All of these live in secrets.h, which is gitignored, so the Wi-Fi password
// and the API token never reach the repository. Copy secrets.example.h to
// secrets.h and fill it in — the sketch will not compile without it.
// ---------------------------------------------------------------------------
#include "secrets.h"

const char* ssid     = WIFI_SSID;
const char* password = WIFI_PASSWORD;
String      googleSheetURL = SHEET_URL;
const char* apiToken = SHEET_TOKEN;
const char* deviceId = DEVICE_ID;

// ---------------------------------------------------------------------------
// 2. HARDWARE — DO NOT CHANGE (physically built and calibrated)
// ---------------------------------------------------------------------------
const int   phPin              = 34;      // ADC1, safe alongside Wi-Fi
float       calibration_offset = 2.50;    // tuned hardware neutral point
float       slope              = -5.70;   // tuned slope
// Divider: sensor Po --10k--> GPIO34 --20k--> GND.
// Those values appear literally in the formula in takeSample(); they are not
// pulled from constants here, so the expression stays byte-identical to the
// one the probe was calibrated against.

// ---------------------------------------------------------------------------
// 3. TIMING — tuned for continuous multi-day logging
//
//    A reading every 5 s gives real noise rejection; uploading the aggregate
//    once a minute keeps the sheet at 1,440 rows/day (~43k rows per month,
//    comfortably inside Sheets limits) and stays well under the Apps Script
//    daily runtime quota. Raise UPLOAD_INTERVAL_MS to 300000 (5 min) for runs
//    longer than a couple of months.
// ---------------------------------------------------------------------------
const unsigned long SAMPLE_INTERVAL_MS = 5000UL;    // read the probe
const unsigned long UPLOAD_INTERVAL_MS = 60000UL;   // push one point
const unsigned long WIFI_RETRY_MS      = 30000UL;   // reconnect attempt spacing
const unsigned long WIFI_RESET_AFTER_MS= 600000UL;  // 10 min offline -> re-init the radio
const unsigned long REBOOT_AFTER_MS    = 1800000UL; // 30 min connected-but-failing -> restart

// Raw samples per reading. Odd number; the highest and lowest few are dropped
// before averaging, which kills mains hum and stirrer spikes.
const int  SAMPLES_PER_READING = 21;
const int  TRIM_EACH_END       = 5;

// Offline buffer. 480 points x 60 s = 8 hours of outage covered.
const int  BUFFER_CAPACITY = 480;
const int  BATCH_SIZE      = 30;    // readings per replay call (keeps the URL ~1.5 kB)

// The buffer is mirrored to flash so it survives a power cut, not just a
// reboot. Written every few buffered readings rather than every one, to keep
// flash wear low — flash is only touched while the uplink is actually down.
const char* BUFFER_PATH        = "/buffer.bin";
const int   PERSIST_EVERY      = 3;   // buffered readings between flash writes

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
struct Reading {
  uint32_t ts;      // unix seconds (UTC), 0 if the clock was not yet set
  uint32_t msAt;    // millis() when this window closed — lets a reading taken
                    // before the first NTP sync still recover its true time
  float    ph;      // mean pH over the aggregation window
  float    phMedian;// robust centre — diverges from the mean if a spike occurred
  float    phSd;    // within-window standard deviation: the row's error bar
  float    phMin;
  float    phMax;
  float    volts;   // reconstructed sensor voltage
  uint16_t adc;     // filtered raw ADC count
  uint16_t samples; // how many probe reads went into it
};

// Every pH value in the current window, kept so median and SD are computed from
// the real distribution rather than a running approximation. 128 slots covers
// an upload interval of up to ~10 minutes at the 5 s sample rate.
const int WINDOW_MAX = 128;
float     winPh[WINDOW_MAX];
int       winCount = 0;

Reading  buffer[BUFFER_CAPACITY];
int      bufHead  = 0;    // next write slot
int      bufCount = 0;    // valid entries

// Aggregation accumulator for the current upload window
float    accPhSum   = 0;
float    accPhMin   =  1e9;
float    accPhMax   = -1e9;
float    accVoltSum = 0;
float    accAdcSum  = 0;
int      accCount   = 0;

unsigned long lastSampleMs   = 0;
unsigned long lastUploadMs   = 0;
unsigned long lastWifiTryMs  = 0;
unsigned long lastSuccessMs  = 0;   // last upload the sheet acknowledged
unsigned long lastLinkOkMs   = 0;   // last time Wi-Fi was actually associated
bool          clockReady     = false;
bool          fsReady        = false;  // LittleFS mounted
int           sincePersist   = 0;      // buffered readings since the last flash write
uint32_t      uploadsOk      = 0;
uint32_t      uploadsFailed  = 0;

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------
void setup() {
  Serial.begin(115200);
  delay(200);

  pinMode(phPin, INPUT);
  // These are the arduino-esp32 defaults; stated explicitly so a core upgrade
  // can never silently change the ADC behaviour the probe was calibrated against.
  analogReadResolution(12);                      // 0..4095
  analogSetPinAttenuation(phPin, ADC_11db);      // full ~0..3.3 V span

  Serial.println();
  Serial.println(F("================================================"));
  Serial.println(F(" Live pH Monitoring — ESP32 node"));
  Serial.print  (F(" Device: ")); Serial.println(deviceId);
  Serial.print  (F(" Upload every ")); Serial.print(UPLOAD_INTERVAL_MS / 1000);
  Serial.println(F(" s"));
  Serial.println(F("================================================"));

  // Mount flash before anything else so a power cut mid-outage can be recovered.
  fsReady = LittleFS.begin(true);        // true = format if the partition is blank
  if (!fsReady) {
    Serial.println(F("LittleFS unavailable — buffer will not survive a power cut."));
    Serial.println(F("(Pick a partition scheme with SPIFFS/LittleFS in Tools > Partition Scheme.)"));
  } else {
    restoreBuffer();
  }

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.setSleep(false);          // sleepy Wi-Fi is the usual cause of stalled uploads
  connectWiFi(20000);

  syncClock();

  lastSuccessMs = millis();
  lastLinkOkMs  = millis();
  lastUploadMs  = millis();
  lastSampleMs  = millis() - SAMPLE_INTERVAL_MS;   // take a reading immediately
}

// ---------------------------------------------------------------------------
// Loop
// ---------------------------------------------------------------------------
void loop() {
  unsigned long now = millis();

  // --- sample the probe -----------------------------------------------------
  if (now - lastSampleMs >= SAMPLE_INTERVAL_MS) {
    lastSampleMs = now;
    takeSample();
  }

  // --- aggregate and upload -------------------------------------------------
  if (now - lastUploadMs >= UPLOAD_INTERVAL_MS) {
    lastUploadMs = now;

    if (accCount > 0) {
      Reading r = closeWindow();
      printReading(r);

      if (WiFi.status() == WL_CONNECTED) {
        if (sendReading(r)) {
          lastSuccessMs = millis();
          uploadsOk++;
          flushBuffer();                 // link is healthy — replay any backlog
        } else {
          uploadsFailed++;
          bufferReading(r);
        }
      } else {
        Serial.println(F("  Wi-Fi down — buffered."));
        bufferReading(r);
      }
    } else {
      Serial.println(F("  No samples this window (check probe wiring)."));
    }
  }

  // --- keep the link alive --------------------------------------------------
  if (WiFi.status() == WL_CONNECTED) {
    lastLinkOkMs = now;
  } else {
    if (now - lastWifiTryMs >= WIFI_RETRY_MS) {
      lastWifiTryMs = now;
      Serial.println(F("Wi-Fi lost — reconnecting..."));
      WiFi.disconnect();
      WiFi.begin(ssid, password);
    }

    // Ten minutes of failed reconnects usually means the radio driver is
    // wedged, not that the router is gone. Cycling the stack clears that
    // WITHOUT a reboot, so the offline buffer survives.
    if (now - lastLinkOkMs >= WIFI_RESET_AFTER_MS) {
      lastLinkOkMs = now;
      Serial.println(F("Wi-Fi down 10 min — re-initialising radio (buffer kept)."));
      WiFi.disconnect(true);
      WiFi.mode(WIFI_OFF);
      delay(500);
      WiFi.mode(WIFI_STA);
      WiFi.setSleep(false);
      WiFi.begin(ssid, password);
      lastWifiTryMs = now;
    }
  }

  // Re-sync the clock every 6 hours so buffered timestamps stay honest.
  static unsigned long lastClockSync = 0;
  if (WiFi.status() == WL_CONNECTED && (!clockReady || now - lastClockSync > 21600000UL)) {
    lastClockSync = now;
    syncClock();
  }

  // --- software watchdog ----------------------------------------------------
  // Reboot ONLY when the link is up but uploads still fail — a hung TLS or
  // exhausted heap that a radio reset will not clear.
  //
  // A plain Wi-Fi outage must NEVER reach here. Rebooting would wipe the RAM
  // buffer, destroying exactly the hours of readings the buffer exists to
  // protect. While Wi-Fi is down the node just keeps sampling and buffering.
  if (WiFi.status() == WL_CONNECTED && now - lastSuccessMs >= REBOOT_AFTER_MS) {
    Serial.println(F("Connected but no upload succeeded in 30 min — restarting."));
    persistBuffer();                     // never reboot with unsaved readings
    Serial.flush();
    delay(200);
    ESP.restart();
  }

  delay(10);
}

// ---------------------------------------------------------------------------
// Measurement — formulas are verbatim from the calibrated build
// ---------------------------------------------------------------------------
void takeSample() {
  int raw[SAMPLES_PER_READING];

  for (int i = 0; i < SAMPLES_PER_READING; i++) {
    raw[i] = analogRead(phPin);
    delay(4);
  }

  // Insertion sort, then average the middle band (trimmed mean).
  for (int i = 1; i < SAMPLES_PER_READING; i++) {
    int key = raw[i], j = i - 1;
    while (j >= 0 && raw[j] > key) { raw[j + 1] = raw[j]; j--; }
    raw[j + 1] = key;
  }

  long sum = 0;
  int  used = 0;
  for (int i = TRIM_EACH_END; i < SAMPLES_PER_READING - TRIM_EACH_END; i++) {
    sum += raw[i];
    used++;
  }
  float avg_adc = (float)sum / (float)used;

  // ---- UNCHANGED CALIBRATED MATH ----
  float esp_voltage    = (avg_adc / 4095.0) * 3.3;
  float sensor_voltage = esp_voltage * ((10000.0 + 20000.0) / 20000.0);
  float phValue        = 7.00 + ((calibration_offset - sensor_voltage) * slope);
  // -----------------------------------

  accPhSum   += phValue;
  accVoltSum += sensor_voltage;
  accAdcSum  += avg_adc;
  if (phValue < accPhMin) accPhMin = phValue;
  if (phValue > accPhMax) accPhMax = phValue;
  accCount++;

  if (winCount < WINDOW_MAX) winPh[winCount++] = phValue;

  Serial.print(F("  sample  pH ")); Serial.print(phValue, 3);
  Serial.print(F("   V "));         Serial.print(sensor_voltage, 4);
  Serial.print(F("   adc "));       Serial.println(avg_adc, 1);
}

Reading closeWindow() {
  Reading r;
  r.ts      = clockReady ? (uint32_t)time(nullptr) : 0;
  r.msAt    = (uint32_t)millis();
  r.ph      = accPhSum / accCount;
  r.phMin   = accPhMin;
  r.phMax   = accPhMax;
  r.volts   = accVoltSum / accCount;
  r.adc     = (uint16_t)(accAdcSum / accCount);
  r.samples = (uint16_t)accCount;

  // Sample standard deviation (n-1). With n == 1 the scatter is undefined
  // rather than zero, so report 0 and let the Samples column tell the story.
  float sumSq = 0;
  for (int i = 0; i < winCount; i++) {
    float d = winPh[i] - r.ph;
    sumSq += d * d;
  }
  r.phSd = (winCount > 1) ? sqrt(sumSq / (winCount - 1)) : 0.0;

  // Median: sort a copy of the window. n is small (12 by default), so an
  // insertion sort is the right tool.
  float sorted[WINDOW_MAX];
  for (int i = 0; i < winCount; i++) sorted[i] = winPh[i];
  for (int i = 1; i < winCount; i++) {
    float key = sorted[i];
    int j = i - 1;
    while (j >= 0 && sorted[j] > key) { sorted[j + 1] = sorted[j]; j--; }
    sorted[j + 1] = key;
  }
  if (winCount == 0)          r.phMedian = r.ph;
  else if (winCount % 2 == 1) r.phMedian = sorted[winCount / 2];
  else                        r.phMedian = (sorted[winCount / 2 - 1] + sorted[winCount / 2]) / 2.0;

  accPhSum = 0; accVoltSum = 0; accAdcSum = 0; accCount = 0;
  accPhMin =  1e9; accPhMax = -1e9;
  winCount = 0;

  return r;
}

void printReading(const Reading& r) {
  Serial.print(F("[upload] pH ")); Serial.print(r.ph, 3);
  Serial.print(F(" +/- "));        Serial.print(r.phSd, 4);
  Serial.print(F("  med "));       Serial.print(r.phMedian, 3);
  Serial.print(F("  (")); Serial.print(r.phMin, 2);
  Serial.print(F(" - ")); Serial.print(r.phMax, 2); Serial.print(F(")"));
  Serial.print(F("  n=")); Serial.print(r.samples);
  Serial.print(F("  buffered=")); Serial.println(bufCount);
}

// ---------------------------------------------------------------------------
// Uplink
// ---------------------------------------------------------------------------

/**
 * The wall-clock time for a reading.
 *
 * A reading taken before NTP first succeeded carries ts == 0. Rather than
 * letting the server stamp it on arrival — which would pile a whole offline
 * stretch onto one instant — we recover its real time from how long ago it was
 * captured. Unsigned subtraction makes the millis() rollover at ~49 days a
 * non-issue.
 */
uint32_t resolveTs(const Reading& r) {
  if (r.ts > 0) return r.ts;
  if (!clockReady) return 0;                       // still no clock: server stamps it
  uint32_t ageMs = (uint32_t)millis() - r.msAt;
  return (uint32_t)time(nullptr) - (ageMs / 1000UL);
}

/** Single live reading, sent as a GET. Returns true when the sheet accepted it. */
bool sendReading(const Reading& r) {
  String url = googleSheetURL;
  url += "?token=" + String(apiToken);
  url += "&dev="   + String(deviceId);
  url += "&ph="    + String(r.ph, 3);
  url += "&med="   + String(r.phMedian, 3);
  url += "&sd="    + String(r.phSd, 4);
  url += "&v="     + String(r.volts, 4);
  url += "&adc="   + String(r.adc);
  url += "&min="   + String(r.phMin, 3);
  url += "&max="   + String(r.phMax, 3);
  url += "&n="     + String(r.samples);
  url += "&rssi="  + String(WiFi.RSSI());
  url += "&up="    + String(millis() / 1000);
  uint32_t ts = resolveTs(r);
  if (ts > 0) url += "&ts=" + String(ts);

  WiFiClientSecure client;
  client.setInsecure();               // Google's cert chain, no pinning needed here

  HTTPClient http;
  http.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);  // Apps Script 302s to googleusercontent
  http.setConnectTimeout(15000);      // milliseconds
  http.setTimeout(15000);             // milliseconds

  if (!http.begin(client, url)) {
    Serial.println(F("  http.begin() failed"));
    return false;
  }

  int code = http.GET();
  String body = (code > 0) ? http.getString() : String();
  http.end();

  bool ok = (code == 200 || code == 302) && body.indexOf("\"ok\":true") >= 0;

  Serial.print(F("  -> HTTP ")); Serial.print(code);
  Serial.print(ok ? F("  OK  ") : F("  FAIL  "));
  Serial.println(body.substring(0, 120));

  return ok;
}

/**
 * Replays buffered readings until the buffer is empty or a call fails.
 *
 * Uses GET, not POST. Apps Script answers a POST with a 302 whose target
 * serves an HTML error page rather than the script's output — the row is
 * written, but the device can never read the ACK, so it would replay the same
 * batch forever and duplicate rows without limit. GET returns JSON reliably,
 * so the batch is packed into one query parameter:
 *
 *   &b=ts,ph,v,adc,min,max,n;ts,ph,v,adc,min,max,n;...
 *
 * At ~45 characters per reading, BATCH_SIZE 30 keeps the URL near 1.5 kB.
 */
void flushBuffer() {
  while (bufCount > 0 && WiFi.status() == WL_CONNECTED) {
    int take = (bufCount < BATCH_SIZE) ? bufCount : BATCH_SIZE;

    // Oldest entries first.
    int start = (bufHead - bufCount + BUFFER_CAPACITY) % BUFFER_CAPACITY;

    String url = googleSheetURL;
    url += "?action=batch";
    url += "&token=" + String(apiToken);
    url += "&dev="   + String(deviceId);
    url += "&b=";

    for (int i = 0; i < take; i++) {
      const Reading& r = buffer[(start + i) % BUFFER_CAPACITY];
      if (i) url += ";";
      url += String(resolveTs(r));  // 0 means "no clock at all" — server stamps it
      url += "," + String(r.ph, 3);
      url += "," + String(r.phMedian, 3);
      url += "," + String(r.phSd, 4);
      url += "," + String(r.volts, 4);
      url += "," + String(r.adc);
      url += "," + String(r.phMin, 3);
      url += "," + String(r.phMax, 3);
      url += "," + String(r.samples);
    }

    Serial.print(F("  replaying ")); Serial.print(take);
    Serial.print(F(" buffered readings... "));

    WiFiClientSecure client;
    client.setInsecure();

    HTTPClient http;
    http.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);
    http.setConnectTimeout(20000);    // milliseconds
    http.setTimeout(20000);           // milliseconds

    if (!http.begin(client, url)) {
      Serial.println(F("begin failed"));
      return;
    }

    int    code = http.GET();
    String body = (code > 0) ? http.getString() : String();
    http.end();

    // Only a parsed ACK clears the backlog. Anything else keeps the readings
    // buffered for the next attempt rather than risking silent data loss.
    bool ok = (code == 200) && body.indexOf("\"ok\":true") >= 0;

    if (!ok) {
      Serial.print(F("failed, HTTP ")); Serial.println(code);
      return;                       // keep the backlog, try again next minute
    }

    bufCount -= take;
    Serial.print(F("ok, ")); Serial.print(bufCount); Serial.println(F(" left"));

    // Keep flash in step with RAM, so a power cut mid-replay cannot resurrect
    // readings that already reached the sheet.
    persistBuffer();
  }
}

/**
 * Buffers a reading and mirrors the buffer to flash every PERSIST_EVERY
 * readings, so at most a couple of minutes' data is exposed to a power cut.
 */
void bufferReading(const Reading& r) {
  pushBuffer(r);
  if (++sincePersist >= PERSIST_EVERY) persistBuffer();
}

/** Ring buffer — when it is full the oldest reading is dropped. */
void pushBuffer(const Reading& r) {
  buffer[bufHead] = r;
  bufHead = (bufHead + 1) % BUFFER_CAPACITY;
  if (bufCount < BUFFER_CAPACITY) {
    bufCount++;
  } else {
    Serial.println(F("  buffer full — oldest reading dropped"));
  }
}

// ---------------------------------------------------------------------------
// Flash persistence — survives a power cut, not just a reboot
//
// Readings are written oldest-first with their timestamps already resolved to
// absolute UTC. A reading captured before NTP ever synced has no absolute time
// and its millis() reference dies with the reboot, so it is deliberately NOT
// persisted — a row with a fabricated timestamp is worse than a missing row.
// ---------------------------------------------------------------------------

void persistBuffer() {
  if (!fsReady) return;

  if (bufCount == 0) {
    LittleFS.remove(BUFFER_PATH);
    sincePersist = 0;
    return;
  }

  File f = LittleFS.open(BUFFER_PATH, "w");
  if (!f) {
    Serial.println(F("  ! could not open buffer file for writing"));
    return;
  }

  int start = (bufHead - bufCount + BUFFER_CAPACITY) % BUFFER_CAPACITY;
  int saved = 0;

  for (int i = 0; i < bufCount; i++) {
    Reading r = buffer[(start + i) % BUFFER_CAPACITY];
    uint32_t ts = resolveTs(r);
    if (ts == 0) continue;              // no clock: cannot survive a reboot
    r.ts = ts;                          // freeze it as absolute before writing
    f.write((const uint8_t*)&r, sizeof(Reading));
    saved++;
  }

  f.close();
  sincePersist = 0;

  if (saved < bufCount) {
    Serial.print(F("  (")); Serial.print(bufCount - saved);
    Serial.println(F(" readings had no clock yet and were not persisted)"));
  }
}

void restoreBuffer() {
  if (!fsReady || !LittleFS.exists(BUFFER_PATH)) return;

  File f = LittleFS.open(BUFFER_PATH, "r");
  if (!f) return;

  Reading r;
  int restored = 0;

  while (f.read((uint8_t*)&r, sizeof(Reading)) == sizeof(Reading)) {
    if (bufCount >= BUFFER_CAPACITY) break;
    if (r.ts == 0) continue;                       // defensive: should never happen
    r.msAt = (uint32_t)millis();                   // stale after reboot; ts wins anyway
    pushBuffer(r);
    restored++;
  }
  f.close();

  if (restored) {
    Serial.print(F("Restored ")); Serial.print(restored);
    Serial.println(F(" buffered readings from flash — they will be replayed."));
  }
}

// ---------------------------------------------------------------------------
// Wi-Fi & clock
// ---------------------------------------------------------------------------
void connectWiFi(unsigned long timeoutMs) {
  Serial.print(F("Connecting to Wi-Fi"));
  WiFi.begin(ssid, password);

  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < timeoutMs) {
    delay(500);
    Serial.print('.');
  }

  if (WiFi.status() == WL_CONNECTED) {
    Serial.print(F("\nConnected. IP "));  Serial.print(WiFi.localIP());
    Serial.print(F("  RSSI "));           Serial.println(WiFi.RSSI());
  } else {
    Serial.println(F("\nNo Wi-Fi yet — logging to buffer, will keep retrying."));
  }
}

/** UTC epoch from NTP, so buffered readings replay with their true time. */
void syncClock() {
  if (WiFi.status() != WL_CONNECTED) return;

  configTime(0, 0, "pool.ntp.org", "time.google.com");

  unsigned long start = millis();
  while (time(nullptr) < 1577836800 && millis() - start < 8000) {
    delay(200);
  }

  clockReady = time(nullptr) > 1577836800;
  if (clockReady) {
    Serial.print(F("Clock synced (UTC epoch ")); Serial.print((uint32_t)time(nullptr));
    Serial.println(F(")"));
  } else {
    Serial.println(F("NTP not reachable — the sheet will stamp arrival time instead."));
  }
}

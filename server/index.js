import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import {
  DEFAULT_DEOJ,
  DEFAULT_TARGET_IP,
  EchonetClient,
  decodeProperty,
  defaultPollingEpcs,
  parsePropertyMap
} from "./echonet.js";
import { endpointCatalog, fetchLanCsv, fetchLanSeries, fetchLanSnapshot } from "./smartcosmoLan.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const dataDir = path.join(root, "data");
const historyPath = path.join(dataDir, "readings.jsonl");
const labelsPath = path.join(dataDir, "circuit-labels.json");
const settingsPath = path.join(dataDir, "app-settings.json");
const defaultPollMs = Number(process.env.POLL_MS ?? 3000);
const defaultEnergyUnitPriceYen = Number(process.env.ENERGY_UNIT_PRICE_YEN ?? 0);
const historyRetentionMs = 24 * 60 * 60 * 1000;
const maxHistoryPoints = 30000;
const maxPublicHistoryPoints = Number(process.env.PUBLIC_HISTORY_POINTS ?? 180);
const historyTailBytes = Number(process.env.HISTORY_TAIL_BYTES ?? 0);
const persistReadings = process.env.PERSIST_READINGS === "1";
const lanCsvRefreshMs = 30 * 60 * 1000;
let pollTimer = null;
let lanCsvTimer = null;
const lanSeriesCache = new Map();

fs.mkdirSync(dataDir, { recursive: true });
const appSettings = loadSettings();

const state = {
  targetIp: appSettings.targetIp,
  deoj: DEFAULT_DEOJ,
  pollMs: defaultPollMs,
  settings: appSettings,
  status: "starting",
  warning: null,
  discoveredObjects: [],
  supportedEpcs: [],
  lanCsv: {
    endpoints: endpointCatalog(),
    snapshot: null,
    selectedSeries: null,
    refreshMs: lanCsvRefreshMs,
    lastError: null
  },
  circuitLabels: loadLabels(),
  lastReading: null,
  history: loadHistory()
};

const echonet = new EchonetClient({ targetIp: state.targetIp });
echonet.on("warning", (message) => {
  state.warning = message;
});

const server = http.createServer(handleRequest);
const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws) => {
  ws.send(JSON.stringify({ type: "state", payload: publicState() }));
});

server.listen(Number(process.env.API_PORT ?? 5174), "0.0.0.0", () => {
  console.log(`API listening on http://0.0.0.0:${server.address().port}`);
});

await boot();

async function handleRequest(req, res) {
  setCorsHeaders(req, res);
  if (req.method === "OPTIONS") {
    sendNoContent(res);
    return;
  }

  const url = new URL(req.url ?? "/", "http://localhost");
  try {
    if (req.method === "GET" && url.pathname === "/api/status") {
      sendJson(res, publicState());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/probe") {
      await probe();
      sendJson(res, publicState());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/poll") {
      const reading = await pollOnce();
      sendJson(res, publicReading(reading));
      return;
    }

    if (req.method === "PUT" && url.pathname === "/api/settings/poll-interval") {
      const body = await readJsonBody(req);
      const nextPollMs = Number(body?.pollMs);
      if (!Number.isFinite(nextPollMs) || nextPollMs < 1000 || nextPollMs > 60000) {
        sendJson(res, { error: "pollMs must be between 1000 and 60000", state: publicState() }, 400);
        return;
      }

      state.pollMs = Math.round(nextPollMs);
      restartPolling();
      broadcast();
      sendJson(res, { state: publicState() });
      return;
    }

    if (req.method === "PUT" && url.pathname === "/api/settings") {
      const body = await readJsonBody(req);
      const nextSettings = normalizeSettings({
        targetIp: body?.targetIp ?? state.settings.targetIp,
        energyUnitPriceYen: body?.energyUnitPriceYen ?? state.settings.energyUnitPriceYen
      });
      if (!isValidIpv4(nextSettings.targetIp)) {
        sendJson(res, { error: "targetIp must be an IPv4 address", state: publicState() }, 400);
        return;
      }

      const targetChanged = nextSettings.targetIp !== state.targetIp;
      state.settings = nextSettings;
      state.targetIp = nextSettings.targetIp;
      echonet.targetIp = nextSettings.targetIp;
      lanSeriesCache.clear();
      state.lanCsv.snapshot = null;
      state.lanCsv.selectedSeries = null;
      state.lanCsv.lastError = null;
      if (targetChanged) {
        state.discoveredObjects = [];
        state.supportedEpcs = [];
        state.lastReading = null;
        state.history = [];
        state.status = "settings-updated";
      }
      saveSettings(nextSettings);
      broadcast();
      sendJson(res, { state: publicState() });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/lan-csv/snapshot") {
      const body = await readJsonBody(req);
      const snapshot = await refreshLanSnapshot(body?.date, { force: body?.force === true });
      sendJson(res, { snapshot: publicLanSnapshot(snapshot), lanCsv: publicLanCsv() });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/lan-csv/series") {
      const body = await readJsonBody(req);
      const series = await refreshLanSeries({
        kind: String(body?.kind ?? "halfHour"),
        date: body?.date ? String(body.date) : undefined,
        force: body?.force === true
      });
      sendJson(res, { series: publicLanSeries(series), lanCsv: publicLanCsv() });
      return;
    }

    const lanCsvMatch = /^\/api\/lan-csv\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && lanCsvMatch) {
      const payload = await fetchLanCsv({
        targetIp: state.targetIp,
        kind: lanCsvMatch[1],
        date: url.searchParams.get("date") ?? undefined
      });
      sendJson(res, payload);
      return;
    }

    const labelMatch = /^\/api\/circuit-labels\/(\d+)$/.exec(url.pathname);
    if (req.method === "PUT" && labelMatch) {
      const body = await readJsonBody(req);
      const index = String(Number.parseInt(labelMatch[1], 10));
      const label = String(body?.label ?? "").trim().slice(0, 48);
      if (Number(index) < 1) {
        sendJson(res, { error: "Invalid circuit index" }, 400);
        return;
      }

      if (label) {
        state.circuitLabels[index] = label;
      } else {
        delete state.circuitLabels[index];
      }

      fs.writeFileSync(labelsPath, `${JSON.stringify(state.circuitLabels, null, 2)}\n`);
      broadcast();
      sendJson(res, { circuitLabels: state.circuitLabels });
      return;
    }

    if (process.env.NODE_ENV === "production" && req.method === "GET") {
      await serveStaticAsset(url.pathname, res);
      return;
    }

    sendJson(res, { error: "Not found" }, 404);
  } catch (error) {
    if (url.pathname === "/api/probe") state.status = "probe-error";
    if (url.pathname.startsWith("/api/lan-csv/")) {
      state.lanCsv.lastError = error.message;
      broadcast();
    }
    sendJson(res, { error: error.message, state: publicState() }, 500);
  }
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (!origin || /^http:\/\/(127\.0\.0\.1|localhost|192\.168\.\d+\.\d+):5173$/.test(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin ?? "*");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function sendNoContent(res) {
  res.statusCode = 204;
  res.end();
}

function sendJson(res, payload, status = 200) {
  const text = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(text));
  res.end(text);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function loadSettings() {
  try {
    return normalizeSettings(JSON.parse(fs.readFileSync(settingsPath, "utf8")));
  } catch {
    return normalizeSettings({
      targetIp: DEFAULT_TARGET_IP,
      energyUnitPriceYen: defaultEnergyUnitPriceYen
    });
  }
}

function saveSettings(settings) {
  fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
}

function normalizeSettings(settings) {
  const energyUnitPriceYen = Number(settings?.energyUnitPriceYen);
  return {
    targetIp: String(settings?.targetIp ?? DEFAULT_TARGET_IP).trim() || DEFAULT_TARGET_IP,
    energyUnitPriceYen: Number.isFinite(energyUnitPriceYen) && energyUnitPriceYen >= 0
      ? Math.round(energyUnitPriceYen * 100) / 100
      : 0
  };
}

function isValidIpv4(value) {
  const parts = String(value).split(".");
  return parts.length === 4 && parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const number = Number(part);
    return number >= 0 && number <= 255;
  });
}

async function serveStaticAsset(pathname, res) {
  const distDir = path.join(root, "dist");
  const safePath = path.normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, "");
  const requested = path.join(distDir, safePath === "/" ? "index.html" : safePath);
  const filePath = requested.startsWith(distDir) && fs.existsSync(requested) && fs.statSync(requested).isFile()
    ? requested
    : path.join(distDir, "index.html");
  const data = await fs.promises.readFile(filePath);
  res.statusCode = 200;
  res.setHeader("Content-Type", contentTypeFor(filePath));
  res.setHeader("Content-Length", data.length);
  res.end(data);
}

function contentTypeFor(filePath) {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".svg")) return "image/svg+xml";
  if (filePath.endsWith(".png")) return "image/png";
  return "application/octet-stream";
}

async function boot() {
  try {
    await probe();
    await pollOnce();
    await refreshLanSnapshot(undefined, { force: true });
  } catch (error) {
    state.status = "offline";
    state.lastError = error.message;
    broadcast();
  }

  restartPolling();
  restartLanCsvRefresh();
}

function restartPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    try {
      await pollOnce();
    } catch (error) {
      state.status = "poll-error";
      state.lastError = error.message;
      broadcast();
    }
  }, state.pollMs);
}

async function refreshLanSnapshot(date, { force = false } = {}) {
  const snapshot = await fetchLanSnapshot({ targetIp: state.targetIp, date });
  cacheLanSeries({
    kind: "halfHour",
    date: snapshot.date,
    series: {
      fetchedAt: snapshot.fetchedAt,
      kind: "halfHour",
      date: snapshot.date,
      endpoint: snapshot.halfHour.endpoint,
      series: snapshot.halfHour,
      parsed: {
        circuitLabels: snapshot.parsed.circuitLabels,
        rows: snapshot.parsed.halfHour
      }
    }
  });
  state.lanCsv.snapshot = snapshot;
  state.lanCsv.selectedSeries = lanSeriesCache.get(`halfHour:${snapshot.date}`)?.series;
  state.lanCsv.endpoints = snapshot.endpoints;
  state.lanCsv.lastError = null;
  state.circuitLabels = { ...snapshot.parsed.circuitLabels, ...state.circuitLabels };
  broadcast();
  return snapshot;
}

async function refreshLanSeries({ kind = "halfHour", date, force = false }) {
  const series = await getCachedLanSeries({ kind, date, force });
  state.lanCsv.selectedSeries = series;
  state.lanCsv.lastError = null;
  state.circuitLabels = { ...series.parsed.circuitLabels, ...state.circuitLabels };
  broadcast();
  return series;
}

async function getCachedLanSeries({ kind = "halfHour", date, force = false }) {
  const normalizedDate = normalizeLanSeriesDate(kind, date);
  const cacheKey = `${kind}:${normalizedDate ?? ""}`;
  const cached = lanSeriesCache.get(cacheKey);
  if (!force && cached && Date.now() - cached.cachedAt < lanCsvRefreshMs) {
    return cached.series;
  }

  const series = await fetchLanSeries({ targetIp: state.targetIp, kind, date: normalizedDate });
  cacheLanSeries({ kind, date: normalizedDate, series });
  return series;
}

function cacheLanSeries({ kind, date, series }) {
  lanSeriesCache.set(`${kind}:${date ?? ""}`, {
    cachedAt: Date.now(),
    series
  });
}

function normalizeLanSeriesDate(kind, date) {
  if (!date) return null;
  const digits = String(date).replace(/\D/g, "");
  if (!digits) return null;
  if (kind === "month") return digits.slice(0, 4);
  if (kind === "day") return digits.slice(0, 6);
  if (kind === "halfHour") return digits.slice(0, 8);
  return digits;
}

function restartLanCsvRefresh() {
  if (lanCsvTimer) clearInterval(lanCsvTimer);
  lanCsvTimer = setInterval(async () => {
    try {
      const today = todayJst();
      const current = state.lanCsv.selectedSeries;
      const series = await getCachedLanSeries({ kind: "halfHour", date: today, force: true });
      state.lanCsv.snapshot = {
        ...(state.lanCsv.snapshot ?? {}),
        date: today,
        fetchedAt: series.fetchedAt,
        halfHour: series.series,
        parsed: {
          ...(state.lanCsv.snapshot?.parsed ?? {}),
          circuitLabels: series.parsed.circuitLabels,
          halfHour: series.parsed.rows
        }
      };
      if (!current || (current.kind === "halfHour" && current.date === today)) {
        state.lanCsv.selectedSeries = series;
      }
      state.lanCsv.lastError = null;
      broadcast();
    } catch (error) {
      state.lanCsv.lastError = error.message;
      broadcast();
    }
  }, lanCsvRefreshMs);
}

async function probe() {
  state.status = "probing";
  broadcast();

  try {
    state.discoveredObjects = await echonet.discoverObjects();
  } catch (error) {
    state.discoveredObjects = [];
    state.lastDiscoveryError = error.message;
  }

  const deoj = state.discoveredObjects.includes("028701") ? "028701" : state.deoj;
  const mapResponse = await echonet.get({ deoj, epcs: [0x9f] });
  const mapProperty = mapResponse.frame.properties.find((p) => p.epc === 0x9f);
  const supported = mapProperty ? parsePropertyMap(mapProperty.edt) : [];

  state.deoj = deoj;
  state.supportedEpcs = supported.map(formatEpc);
  state.status = "online";
  delete state.lastError;
  broadcast();
}

async function pollOnce() {
  state.status = "polling";

  const supported = state.supportedEpcs.map((epc) => Number.parseInt(epc.slice(2), 16));
  const epcs = supported.length > 0 ? supported : defaultPollingEpcs;
  const chunks = chunk(epcs, 12);
  const properties = [];
  const rawFrames = [];

  for (const epcChunk of chunks) {
    const response = await echonet.get({ deoj: state.deoj, epcs: epcChunk });
    rawFrames.push(response.frame.hex);
    for (const property of response.frame.properties) {
      properties.push(decodeProperty(property));
    }
  }

  const summary = summarize(properties);
  const lanInstant = await fetchLanInstantSummary().catch((error) => {
    state.warning = `InstVal.csv main read failed: ${error.message}`;
    return null;
  });
  if (lanInstant?.mainPower) {
    summary.lanInstant = lanInstant;
    summary.likelyPower = lanInstant.mainPower;
  }

  const reading = {
    at: new Date().toISOString(),
    targetIp: state.targetIp,
    deoj: state.deoj,
    properties,
    summary,
    rawFrames
  };

  state.lastReading = reading;
  const historyReading = slimHistoryReading(reading);
  state.history = pruneHistory([...state.history, historyReading]);
  state.status = "online";
  delete state.lastError;
  if (persistReadings) {
    fs.promises.appendFile(historyPath, `${JSON.stringify(historyReading)}\n`).catch((error) => {
      state.warning = `Reading log write failed: ${error.message}`;
    });
  }
  broadcastReading(reading, historyReading);
  return reading;
}

function slimHistoryReading(reading) {
  return {
    at: reading.at,
    summary: {
      likelyPower: slimPowerSummary(reading.summary?.likelyPower),
      lanInstant: slimLanInstant(reading.summary?.lanInstant),
      instantCircuitList: slimCircuitList(reading.summary?.instantCircuitList),
      propertyCount: reading.summary?.propertyCount ?? null
    }
  };
}

function publicState() {
  return {
    ...state,
    lanCsv: publicLanCsv(),
    lastReading: publicReading(state.lastReading),
    history: compactHistory(state.history, maxPublicHistoryPoints)
  };
}

function publicLanCsv() {
  return {
    endpoints: state.lanCsv.endpoints,
    snapshot: publicLanSnapshot(state.lanCsv.snapshot),
    selectedSeries: publicLanSeries(state.lanCsv.selectedSeries),
    refreshMs: state.lanCsv.refreshMs,
    lastError: state.lanCsv.lastError
  };
}

function publicLanSnapshot(snapshot) {
  if (!snapshot) return null;
  return {
    fetchedAt: snapshot.fetchedAt,
    date: snapshot.date,
    endpoints: snapshot.endpoints,
    parsed: {
      deviceTime: snapshot.parsed?.deviceTime ?? null,
      circuitLabels: snapshot.parsed?.circuitLabels ?? {},
      instant: [],
      halfHour: []
    }
  };
}

function publicLanSeries(series) {
  if (!series) return null;
  return {
    fetchedAt: series.fetchedAt,
    kind: series.kind,
    date: series.date ?? null,
    endpoint: series.endpoint,
    fallback: series.fallback ?? null,
    parsed: {
      circuitLabels: series.parsed?.circuitLabels ?? {},
      rows: series.parsed?.rows ?? []
    }
  };
}

function publicReading(reading) {
  if (!reading) return null;
  return {
    at: reading.at,
    targetIp: reading.targetIp,
    deoj: reading.deoj,
    summary: {
      likelyPower: slimPowerSummary(reading.summary?.likelyPower),
      lanInstant: slimLanInstant(reading.summary?.lanInstant),
      accumulatedTotal: reading.summary?.accumulatedTotal ?? null,
      instantCircuitList: slimCircuitList(reading.summary?.instantCircuitList),
      accumulatedCircuitList: slimCircuitList(reading.summary?.accumulatedCircuitList),
      propertyCount: reading.summary?.propertyCount ?? null
    }
  };
}

function compactHistory(history, maxPoints) {
  if (history.length <= maxPoints) return history;
  const result = [];
  const step = (history.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i += 1) {
    result.push(history[Math.round(i * step)]);
  }
  return result;
}

function slimPowerSummary(summary) {
  if (!summary) return null;
  return {
    epc: summary.epc,
    label: summary.label,
    value: summary.value ?? null,
    unsigned: summary.unsigned ?? null
  };
}

function slimLanInstant(summary) {
  if (!summary) return null;
  return {
    at: summary.at ?? null,
    mainRaw: summary.mainRaw ?? null,
    mainSigned: summary.mainSigned ?? null,
    mainW: summary.mainW ?? null
  };
}

async function fetchLanInstantSummary() {
  const payload = await fetchLanCsv({ targetIp: state.targetIp, kind: "instant", timeoutMs: 2200 });
  const row = payload.csv.rows[0];
  const mainSigned = signedHexValue(row?.Main);
  if (!Number.isFinite(mainSigned)) return null;
  const mainW = mainSigned * 10;
  return {
    at: row?.YYYYMMDDhhmm ?? null,
    mainRaw: row?.Main ?? null,
    mainSigned,
    mainW,
    mainPower: {
      epc: "InstVal.Main",
      label: "主幹CT瞬時電力",
      value: mainW,
      unsigned: mainW,
      raw: row?.Main ?? null
    }
  };
}

function signedHexValue(value) {
  if (!value || /^7?F+$/i.test(value)) return null;
  const decoded = Number.parseInt(value, 16);
  if (!Number.isFinite(decoded)) return null;
  return decoded & 0x8000 ? decoded - 0x10000 : decoded;
}

function slimCircuitList(summary) {
  if (!summary?.list?.values) return null;
  return {
    epc: summary.epc,
    label: summary.label,
    list: {
      values: summary.list.values.map((item) => ({
        index: item.index,
        signed: item.signed ?? null,
        unsigned: item.unsigned ?? null
      }))
    }
  };
}

function summarize(properties) {
  const candidates = properties.filter((p) => {
    const code = Number.parseInt(p.epc.slice(2), 16);
    return code >= 0xb0 || code >= 0xc0 || code >= 0xe0;
  });
  const numeric = candidates
    .map((p) => ({ epc: p.epc, label: p.label, value: p.value, unsigned: p.unsigned, raw: p.raw, list: p.list }))
    .filter((p) => p.value !== null || p.list);

  const instantCircuitList =
    numeric.find((p) => p.epc === "0xB7" && p.list?.values?.length) ??
    numeric.find((p) => /瞬時電力リスト/.test(p.label) && p.list?.values?.length) ??
    numeric.find((p) => p.list?.values?.length);
  const accumulatedCircuitList =
    numeric.find((p) => p.epc === "0xB3" && p.list?.values?.length) ??
    numeric.find((p) => /積算.*リスト/.test(p.label) && p.list?.values?.length) ??
    null;
  const totalCircuitPower =
    instantCircuitList?.epc === "0xB7"
      ? instantCircuitList.list.values.reduce((sum, item) => sum + (Number.isFinite(item.signed) ? item.signed : 0), 0)
      : null;
  const totalAccumulated =
    accumulatedCircuitList?.list?.values?.reduce((sum, item) => sum + (Number.isFinite(item.unsigned) ? item.unsigned : 0), 0) ?? null;
  const likelyPower =
    totalCircuitPower !== null
      ? { epc: instantCircuitList.epc, label: "回路別瞬時電力合計", value: totalCircuitPower, unsigned: totalCircuitPower, raw: instantCircuitList.raw, list: instantCircuitList.list }
      : numeric.find((p) => /瞬時電力/.test(p.label) && p.value !== null) ?? numeric[0] ?? null;

  return {
    likelyPower,
    accumulatedTotal: totalAccumulated,
    circuitList: instantCircuitList,
    instantCircuitList,
    accumulatedCircuitList,
    propertyCount: properties.length,
    numeric
  };
}

function broadcast() {
  const message = JSON.stringify({ type: "state", payload: publicState() });
  for (const ws of wss.clients) {
    if (ws.readyState === ws.OPEN) {
      ws.send(message);
    }
  }
}

function broadcastReading(lastReading, historyReading) {
  const message = JSON.stringify({
    type: "reading",
    payload: {
      status: state.status,
      warning: state.warning,
      lastError: state.lastError,
      lastReading: publicReading(lastReading),
      historyReading
    }
  });
  for (const ws of wss.clients) {
    if (ws.readyState === ws.OPEN) {
      ws.send(message);
    }
  }
}

function loadHistory() {
  if (!fs.existsSync(historyPath)) return [];
  if (historyTailBytes <= 0) return [];
  const stat = fs.statSync(historyPath);
  const start = Math.max(0, stat.size - historyTailBytes);
  const fd = fs.openSync(historyPath, "r");
  const buffer = Buffer.alloc(stat.size - start);
  fs.readSync(fd, buffer, 0, buffer.length, start);
  fs.closeSync(fd);
  const text = buffer.toString("utf8");
  const firstLineBreak = start > 0 ? text.indexOf("\n") : -1;
  const loaded = text
    .slice(firstLineBreak >= 0 ? firstLineBreak + 1 : 0)
    .trim()
    .split("\n")
    .filter(Boolean)
    .slice(-maxHistoryPoints)
    .map((line) => {
      try {
        return slimHistoryReading(JSON.parse(line));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  return pruneHistory(loaded);
}

function pruneHistory(history) {
  const latestAt = history.at(-1)?.at ? new Date(history.at(-1).at).getTime() : Date.now();
  const since = latestAt - historyRetentionMs;
  return history
    .filter((reading) => {
      const at = new Date(reading.at).getTime();
      return Number.isFinite(at) && at >= since;
    })
    .slice(-maxHistoryPoints);
}

function todayJst() {
  const formatter = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  const parts = Object.fromEntries(formatter.formatToParts(new Date()).map((part) => [part.type, part.value]));
  return `${parts.year}${parts.month}${parts.day}`;
}

function loadLabels() {
  if (!fs.existsSync(labelsPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(labelsPath, "utf8"));
  } catch {
    return {};
  }
}

function chunk(values, size) {
  const result = [];
  for (let i = 0; i < values.length; i += size) {
    result.push(values.slice(i, i + size));
  }
  return result;
}

function formatEpc(epc) {
  return `0x${epc.toString(16).padStart(2, "0").toUpperCase()}`;
}

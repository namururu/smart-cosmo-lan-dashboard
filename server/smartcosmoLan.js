const CSV_ENDPOINTS = {
  datetime: "/csv/DateTime.csv",
  instant: "/csv/InstVal.csv",
  halfHour: "/csv/30minIntgVal.csv",
  day: "/csv/DayIntgVal.csv",
  month: "/csv/MonIntgVal.csv",
  dayMax30m: "/csv/DayMax30minIntgVal.csv",
  dayMin30m: "/csv/DayMin30minIntgVal.csv",
  monthMax30m: "/csv/MonMax30minIntgVal.csv",
  monthMin30m: "/csv/MonMin30minIntgVal.csv",
  yearMaxMin30m: "/csv/YearMaxMin30minIntgVal.csv",
  powerRates: "/csv/PowerRates.csv",
  circuitNames: "/csv/CircName.csv",
  circuitSetup: "/csv/CircSetUp.csv",
  errorInfo: "/csv/ErrInfo.csv",
  firmUpInfo: "/csv/FirmUpInfo.csv"
};

export function endpointCatalog() {
  return Object.entries(CSV_ENDPOINTS).map(([key, path]) => ({ key, path }));
}

export async function fetchLanCsv({ targetIp, kind, date, timeoutMs = 5000 }) {
  const endpoint = CSV_ENDPOINTS[kind];
  if (!endpoint) {
    throw new Error(`Unknown Smart Cosmo LAN CSV endpoint: ${kind}`);
  }

  const url = new URL(`http://${targetIp}${endpoint}`);
  const normalizedDate = normalizeCsvDateParam(kind, date);
  if (normalizedDate) url.searchParams.set("date", normalizedDate);

  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { signal: controller.signal });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} from ${url}`);
      }
      return {
        kind,
        endpoint,
        url: url.toString(),
        fetchedAt: new Date().toISOString(),
        csv: parseSmartCosmoCsv(text)
      };
    } catch (error) {
      lastError = error;
      await wait(350 + attempt * 350);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new Error(`Failed to fetch ${url}`);
}

function normalizeCsvDateParam(kind, date) {
  if (!date) return undefined;
  const digits = String(date).replace(/\D/g, "");
  if (!digits) return undefined;
  if (kind === "month") return digits.slice(0, 4);
  if (kind === "day") return digits.slice(0, 6);
  if (kind === "halfHour") return digits.slice(0, 8);
  return digits;
}

export async function fetchLanSnapshot({ targetIp, date = todayJst() }) {
  const datetime = await fetchLanCsv({ targetIp, kind: "datetime" });
  await wait(220);
  const instant = await fetchLanCsv({ targetIp, kind: "instant" });
  await wait(220);
  const circuitNames = await fetchLanCsv({ targetIp, kind: "circuitNames" });
  await wait(220);
  const halfHour = await fetchLanCsv({ targetIp, kind: "halfHour", date });

  return {
    fetchedAt: new Date().toISOString(),
    date,
    endpoints: endpointCatalog(),
    datetime,
    instant,
    circuitNames,
    halfHour,
    parsed: {
      deviceTime: datetime.csv.rows[0]?.YYYYMMDDhhmmss ?? null,
      circuitLabels: extractCircuitLabels(circuitNames.csv),
      instant: decodeInstantRows(instant.csv),
      halfHour: decodeElectricalRows(halfHour.csv)
    }
  };
}

export async function fetchLanSeries({ targetIp, kind = "halfHour", date }) {
  const circuitNames = await fetchLanCsv({ targetIp, kind: "circuitNames" });
  await wait(220);
  const normalizedDate = normalizeCsvDateParam(kind, date) ?? null;
  const series = await fetchLanCsv({ targetIp, kind, date: normalizedDate });
  let rows = decodeElectricalRows(series.csv);
  let fallback = null;

  if (kind === "day" && normalizedDate?.length === 6 && rows.length === 0) {
    await wait(220);
    const monthSeries = await fetchLanCsv({ targetIp, kind: "month", date: normalizedDate.slice(0, 4) });
    const monthRows = monthSeries.csv.rows.filter((row) => String(row.YYYYMMDDhhmm ?? "").startsWith(normalizedDate));
    rows = decodeElectricalRows({ ...monthSeries.csv, rows: monthRows })
      .map((row) => ({ ...row, sourceGranularity: "month" }));
    if (rows.length > 0) {
      fallback = {
        fromKind: "month",
        fromEndpoint: monthSeries.endpoint,
        reason: "day-series-empty",
        label: "日別データなし / 月合計のみ"
      };
    }
  }

  return {
    fetchedAt: new Date().toISOString(),
    kind,
    date: normalizedDate,
    endpoint: series.endpoint,
    series,
    fallback,
    parsed: {
      circuitLabels: extractCircuitLabels(circuitNames.csv),
      rows
    }
  };
}

export function parseSmartCosmoCsv(text) {
  const lines = text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const returnLine = lines.find((line) => line.startsWith("Return,"));
  const errorIndex = lines.findIndex((line) => line.startsWith("Err,"));
  const headerIndex = lines.findIndex((line) => line.includes(",") && !line.startsWith("Return,") && !line.startsWith("Err,") && !line.startsWith("CRC,") && line !== "0,,");
  const crcLine = lines.find((line) => line.startsWith("CRC,"));
  const headers = headerIndex >= 0 ? splitCsvLine(lines[headerIndex]) : [];
  const rows = headerIndex >= 0
    ? lines
      .slice(headerIndex + 1)
      .filter((line) => !line.startsWith("CRC,"))
      .map(splitCsvLine)
      .filter((values) => values.length > 0)
      .map((values) => Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ""])))
    : [];

  return {
    returnCode: returnLine?.split(",")[1] ?? null,
    error: errorIndex >= 0 ? splitCsvLine(lines[errorIndex + 1] ?? "") : null,
    headers,
    rows,
    crc: crcLine?.split(",")[1] ?? null,
    raw: text
  };
}

function splitCsvLine(line) {
  return line.split(",").map((value) => value.trim());
}

function extractCircuitLabels(csv) {
  const row = csv.rows[0] ?? {};
  const labels = {};
  for (const [key, value] of Object.entries(row)) {
    if (!key.endsWith("nm") || !value) continue;
    const index = circuitColumnIndex(key.replace(/nm$/, ""));
    if (index !== null) labels[String(index)] = value;
  }
  return labels;
}

function decodeInstantRows(csv) {
  return csv.rows.map((row) => {
    const mainSigned = signedHex(row.Main);
    return {
      datetime: parseSmartCosmoTime(row.YYYYMMDDhhmm),
      totalW: Number.isFinite(mainSigned) ? mainSigned * 10 : null,
      mainSigned,
      circuits: decodeCircuitColumns(row, "instant")
    };
  });
}

function decodeElectricalRows(csv) {
  return csv.rows.map((row) => ({
    datetime: parseSmartCosmoTime(row.YYYYMMDDhhmm),
    mainPlusWh: unsignedHex(row["Main+"]),
    mainMinusWh: unsignedHex(row["Main-"]),
    pv1Wh: unsignedHex(row.PV1),
    pv2Wh: unsignedHex(row.PV2),
    otWh: unsignedHex(row.Ot),
    ecWh: unsignedHex(row.EC),
    circuits: decodeCircuitColumns(row, "energy")
  }));
}

function decodeCircuitColumns(row, mode) {
  return Object.entries(row)
    .map(([key, value]) => {
      const index = circuitColumnIndex(key);
      if (index === null) return null;
      const decoded = mode === "instant" ? signedHex(value) : unsignedHex(value);
      return {
        index,
        column: key,
        raw: value,
        value: decoded,
        kwh: Number.isFinite(decoded) ? decoded / 1000 : null
      };
    })
    .filter(Boolean);
}

function circuitColumnIndex(column) {
  const rc = /^RC(\d+)$/.exec(column);
  if (rc) return Number(rc[1]);
  return null;
}

function unsignedHex(value) {
  if (!value || /^F+$/i.test(value)) return null;
  const decoded = Number.parseInt(value, 16);
  return Number.isFinite(decoded) ? decoded : null;
}

function signedHex(value) {
  if (!value || /^7?F+$/i.test(value)) return null;
  const decoded = Number.parseInt(value, 16);
  if (!Number.isFinite(decoded)) return null;
  return decoded & 0x8000 ? decoded - 0x10000 : decoded;
}

function parseSmartCosmoTime(value) {
  if (!value || value.length < 12) return null;
  const year = value.slice(0, 4);
  const month = value.slice(4, 6);
  const day = value.slice(6, 8);
  const hour = value.slice(8, 10);
  const minute = value.slice(10, 12);
  const second = value.slice(12, 14) || "00";
  return `${year}-${month}-${day}T${hour}:${minute}:${second}+09:00`;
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

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

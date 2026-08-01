import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

const apiHost = `${location.protocol}//${location.hostname}:5174`;
const apiBase = location.port === "5173" ? apiHost : "";
const wsUrl = `${(apiBase || location.origin).replace(/^http/, "ws")}/ws`;
const lanModes = [
  { key: "today", label: "今日", apiKind: "halfHour", precision: "today", title: "今日の30分履歴", unitLabel: "30分ごとの積算", endpointLabel: "30分ごと" },
  { key: "yesterday", label: "昨日", apiKind: "halfHour", precision: "yesterday", title: "昨日の30分履歴", unitLabel: "30分ごとの積算", endpointLabel: "30分ごと" },
  { key: "date30", label: "指定日", apiKind: "halfHour", precision: "day", title: "指定日の30分履歴", unitLabel: "30分ごとの積算", endpointLabel: "30分ごと" },
  { key: "month", label: "月間(日別)", apiKind: "day", precision: "month", title: "月間（日別）", unitLabel: "1日ごとの積算", endpointLabel: "日別" },
  { key: "year", label: "月別(年指定)", apiKind: "month", precision: "year", title: "月別積算", unitLabel: "1か月ごとの積算", endpointLabel: "月別" }
];
const pollIntervalOptions = [1000, 3000, 5000, 10000, 30000];
const historyRetentionMs = 24 * 60 * 60 * 1000;
const maxHistoryPoints = 30000;
const maxInstantChartPoints = 720;
const instantAxisOptions = [
  { key: "15m", label: "15分", ms: 15 * 60 * 1000 },
  { key: "1h", label: "1時間", ms: 60 * 60 * 1000 },
  { key: "3h", label: "3時間", ms: 3 * 60 * 60 * 1000 },
  { key: "6h", label: "6時間", ms: 6 * 60 * 60 * 1000 },
  { key: "12h", label: "12時間", ms: 12 * 60 * 60 * 1000 },
  { key: "24h", label: "24時間", ms: 24 * 60 * 60 * 1000 }
];
const instantAxisStorageKey = "dashboard-instant-axis";
const defaultEnergyUnitPriceYen = 0;

export default function App() {
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const [activeTask, setActiveTask] = useState(null);
  const [lanDate, setLanDate] = useState(todayInputValue());
  const [lanMode, setLanMode] = useState("today");
  const [instantAxisKey, setInstantAxisKey] = useState(() => savedInstantAxisKey());
  const [modeHydrated, setModeHydrated] = useState(false);
  const [theme, setTheme] = useState(() => localStorage.getItem("dashboard-theme") ?? "dark");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsDraft, setSettingsDraft] = useState({ targetIp: "", energyUnitPriceYen: "" });
  const lanRequestRef = useRef(0);
  const manualHistoryHoldRef = useRef(0);

  useEffect(() => {
    fetch(`${apiBase}/api/status`)
      .then((res) => res.json())
      .then((payload) => setState((current) => mergeStateUpdate(current, payload)))
      .catch(() => {});

    const ws = new WebSocket(wsUrl);
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.type === "state") setState((current) => mergeStateUpdate(current, message.payload));
      if (message.type === "reading") {
        setState((current) => mergeReadingUpdate(current, message.payload));
      }
    };
    return () => ws.close();
  }, []);

  useEffect(() => {
    if (modeHydrated || !state?.lanCsv?.selectedSeries) return;
    const inferred = modeKeyForSeries(state.lanCsv.selectedSeries);
    if (inferred) setLanMode(inferred);
    if (state.lanCsv.selectedSeries.date) setLanDate(inputFromSeriesDate(state.lanCsv.selectedSeries.date));
    setModeHydrated(true);
  }, [modeHydrated, state?.lanCsv?.selectedSeries]);

  useEffect(() => {
    document.body.dataset.theme = theme;
    localStorage.setItem("dashboard-theme", theme);
  }, [theme]);

  useEffect(() => {
    localStorage.setItem(instantAxisStorageKey, instantAxisKey);
  }, [instantAxisKey]);

  useEffect(() => {
    if (!state?.settings) return;
    setSettingsDraft({
      targetIp: state.settings.targetIp ?? "",
      energyUnitPriceYen: String(state.settings.energyUnitPriceYen ?? "")
    });
  }, [state?.settings]);

  const latest = state?.lastReading;
  const rows = latest?.properties ?? [];
  const history = state?.history ?? [];
  const circuitLabels = state?.circuitLabels ?? {};
  const lanSnapshot = state?.lanCsv?.snapshot;
  const selectedLanSeries = state?.lanCsv?.selectedSeries;
  const selectedLanMode = lanModes.find((mode) => mode.key === lanMode) ?? lanModes[0];
  const displayedLanMode = displayModeForSeries(selectedLanSeries, selectedLanMode, lanDate) ?? selectedLanMode;
  const deviceDate = deviceInputValue(lanSnapshot?.parsed?.deviceTime) ?? todayInputValue();
  const lanRows = selectedLanSeries?.parsed?.rows ?? lanSnapshot?.parsed?.halfHour ?? [];
  const lanCircuitLabels = selectedLanSeries?.parsed?.circuitLabels ?? lanSnapshot?.parsed?.circuitLabels ?? {};
  const mergedLabels = { ...lanCircuitLabels, ...circuitLabels };
  const instantSource = latest?.summary?.instantCircuitList ?? latest?.summary?.circuitList;
  const selectedInstantAxis = instantAxisOptions.find((option) => option.key === instantAxisKey) ?? instantAxisOptions[0];
  const instantHistory = useMemo(() => filterHistoryByWindow(history, selectedInstantAxis.ms), [history, selectedInstantAxis.ms]);
  const chartInstantHistory = useMemo(() => sampleHistory(instantHistory, maxInstantChartPoints), [instantHistory]);
  const instantCircuits = useMemo(() => makeCircuitRows(instantSource, mergedLabels, "W"), [instantSource, mergedLabels]);
  const instantTrendData = useMemo(() => historyPointSeries(chartInstantHistory, (reading) => reading.summary?.likelyPower?.value), [chartInstantHistory]);
  const instantTrend = useMemo(() => instantTrendData.map((point) => point.value), [instantTrendData]);
  const instantTrendLabels = useMemo(() => instantTrendData.map((point) => point.label), [instantTrendData]);
  const instantTrendTimes = useMemo(() => instantTrendData.map((point) => point.at), [instantTrendData]);
  const instantTrendMax = useMemo(() => maxFinite(instantTrend), [instantTrend]);
  const instantCircuitSeries = useMemo(() => buildCircuitSeries(chartInstantHistory, "instantCircuitList", instantCircuits), [chartInstantHistory, instantCircuits]);
  const lanMainTrend = useMemo(() => lanRows.map((row) => whToKwh(row.mainPlusWh)).filter(Number.isFinite), [lanRows]);
  const lanTotalKwh = useMemo(() => lanMainTrend.reduce((sum, value) => sum + value, 0), [lanMainTrend]);
  const lanSeriesDate = selectedLanSeries?.date ?? dateForMode(lanDate, displayedLanMode);
  const lanMainLabels = useMemo(() => buildLanTrendLabels(lanRows, displayedLanMode, lanSeriesDate), [lanRows, displayedLanMode, lanSeriesDate]);
  const lanCircuitSeries = useMemo(() => buildLanCircuitSeries(lanRows, mergedLabels), [lanRows, mergedLabels]);
  const latestLanCircuits = useMemo(() => latestLanCircuitRows(lanRows, mergedLabels), [lanRows, mergedLabels]);
  const latestWatts = latest?.summary?.likelyPower?.value ?? latest?.summary?.likelyPower?.unsigned;
  const latestPowerLabel = latest?.summary?.likelyPower?.label ?? "瞬時電力";
  const previousWatts = useMemo(() => previousInstantValue(history, latest?.at), [history, latest?.at]);
  const latestAccumulated = latest?.summary?.accumulatedTotal;
  const energyUnitPriceYen = state?.settings?.energyUnitPriceYen ?? defaultEnergyUnitPriceYen;

  async function run(path, label = "通信中") {
    setBusy(true);
    setActiveTask({ label, startedAt: Date.now() });
    try {
      const response = await fetch(`${apiBase}${path}`, { method: "POST" });
      const payload = await response.json();
      const nextState = payload.state ?? (await fetch(`${apiBase}/api/status`).then((res) => res.json()));
      setState((current) => mergeStateUpdate(current, nextState));
    } finally {
      setBusy(false);
      setActiveTask(null);
    }
  }

  async function saveCircuitLabel(index, label) {
    const response = await fetch(`${apiBase}/api/circuit-labels/${index}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label })
    });
    const payload = await response.json();
    setState((current) => ({ ...(current ?? {}), circuitLabels: payload.circuitLabels }));
  }

  async function refreshLanCsv(modeKey = lanMode, dateInput = lanDate, { force = false } = {}) {
    const requestId = lanRequestRef.current + 1;
    lanRequestRef.current = requestId;
    const mode = lanModes.find((item) => item.key === modeKey) ?? lanModes[0];
    setBusy(true);
    setActiveTask({ label: `${mode.label}の積算を${force ? "再取得" : "取得"}中`, startedAt: Date.now() });
    try {
      const response = await fetch(`${apiBase}/api/lan-csv/series`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: mode.apiKind, date: dateForMode(dateInput, mode), force })
      });
      const payload = await response.json();
      if (requestId !== lanRequestRef.current) return;
      if (payload.state) {
        setState((current) => mergeStateUpdate(current, payload.state));
      } else if (payload.lanCsv) {
        setState((current) => mergeLanCsvUpdate(current, payload.lanCsv));
      } else {
        const nextState = await fetch(`${apiBase}/api/status`).then((res) => res.json());
        setState((current) => mergeStateUpdate(current, nextState));
      }
    } finally {
      if (requestId === lanRequestRef.current) {
        setBusy(false);
        setActiveTask(null);
      }
    }
  }

  function pauseHistoryRotation() {
    manualHistoryHoldRef.current = Date.now() + 5 * 60 * 1000;
  }

  async function updatePollInterval(pollMs) {
    setBusy(true);
    setActiveTask({ label: "取込間隔を更新中", startedAt: Date.now() });
    try {
      const response = await fetch(`${apiBase}/api/settings/poll-interval`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pollMs })
      });
      const payload = await response.json();
      const nextState = payload.state ?? (await fetch(`${apiBase}/api/status`).then((res) => res.json()));
      setState((current) => mergeStateUpdate(current, nextState));
    } finally {
      setBusy(false);
      setActiveTask(null);
    }
  }

  async function saveSettings(event) {
    event.preventDefault();
    setBusy(true);
    setActiveTask({ label: "設定を保存中", startedAt: Date.now() });
    try {
      const response = await fetch(`${apiBase}/api/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetIp: settingsDraft.targetIp,
          energyUnitPriceYen: Number(settingsDraft.energyUnitPriceYen)
        })
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "設定を保存できませんでした");
      setState((current) => mergeStateUpdate(current, payload.state));
      setSettingsOpen(false);
    } finally {
      setBusy(false);
      setActiveTask(null);
    }
  }

  useEffect(() => {
    if (!modeHydrated) return undefined;
    const signageModes = ["today", "month", "year"];
    const timer = setInterval(() => {
      if (busy) return;
      if (Date.now() < manualHistoryHoldRef.current) return;
      const currentIndex = Math.max(0, signageModes.indexOf(lanMode));
      const nextModeKey = signageModes[(currentIndex + 1) % signageModes.length];
      const nextMode = lanModes.find((mode) => mode.key === nextModeKey) ?? lanModes[0];
      const nextDate = coerceDateForMode(lanDate, nextMode, deviceDate);
      setLanMode(nextModeKey);
      setLanDate(nextDate);
      refreshLanCsv(nextModeKey, nextDate);
    }, 45000);
    return () => clearInterval(timer);
  }, [busy, deviceDate, lanDate, lanMode, modeHydrated]);

  return (
    <main className="app-shell">
      <section className="topbar">
        <div>
          <p className="meta">Smart Cosmo LAN</p>
          <h1>電力モニター</h1>
        </div>
        <SignageClock status={state?.status ?? "loading"} />
        <div className="actions">
          <button className="theme-toggle" onClick={() => setTheme((current) => current === "dark" ? "light" : "dark")}>
            {theme === "dark" ? "ライト" : "ダーク"}
          </button>
          <button className="icon-button" aria-label="設定" onClick={() => setSettingsOpen(true)} disabled={busy}>⚙</button>
          <button onClick={() => {
            pauseHistoryRotation();
            refreshLanCsv(lanMode, lanDate, { force: true });
          }} disabled={busy}>
            {activeTask?.label?.includes("積算") ? <Spinner /> : null}
            {activeTask?.label?.includes("積算") ? "更新中" : "履歴更新"}
          </button>
          <button onClick={() => run("/api/probe", "機器を確認中")} disabled={busy}>
            {activeTask?.label === "機器を確認中" ? <Spinner /> : null}
            {activeTask?.label === "機器を確認中" ? "確認中" : "機器確認"}
          </button>
          <button onClick={() => run("/api/poll", "現在値を更新中")} disabled={busy}>
            {activeTask?.label === "現在値を更新中" ? <Spinner /> : null}
            {activeTask?.label === "現在値を更新中" ? "更新中" : "現在値更新"}
          </button>
        </div>
        <PollIntervalControl pollMs={state?.pollMs ?? 3000} busy={busy} onChange={updatePollInterval} />
      </section>
      <ActivityBanner task={activeTask} />
      <SettingsDialog
        busy={busy}
        draft={settingsDraft}
        open={settingsOpen}
        onChange={setSettingsDraft}
        onClose={() => setSettingsOpen(false)}
        onSubmit={saveSettings}
      />

      <section className="status-grid">
        <PowerMetric
          watts={latestWatts}
          previousWatts={previousWatts}
          readingAt={latest?.at}
          detail={`${latestPowerLabel} / ${Math.round((state?.pollMs ?? 3000) / 1000)}秒ごとに自動更新`}
        />
        <Metric
          title="積算"
          value={formatKwhTotal(lanTotalKwh)}
          subValue={formatEstimatedYen(lanTotalKwh, energyUnitPriceYen)}
          detail={csvAccumulationDetail(lanRows, displayedLanMode, selectedLanSeries?.fallback)}
          badge={displayedLanMode}
          flashKey={`${displayedLanMode.key}-${selectedLanSeries?.date ?? ""}-${lanRows.length}-${lanTotalKwh}`}
        />
        <Metric title="最終更新" value={latest ? timeLabel(latest.at) : "--"} detail={`${state?.targetIp ?? "IP未設定"} / ${state?.status ?? "loading"}`} tone={state?.status === "online" ? "good" : "warn"} />
      </section>

      <section className="dashboard-columns">
        <div className="dashboard-column">
          <TrendPanel
            title="リアルタイム推移"
            subtitle={`${latestPowerLabel}をWで追跡し、表示範囲の最大値を強調します。`}
            value={formatNumber(instantTrendMax ?? latestWatts, "W")}
            valueLabel="最大"
            points={instantTrend}
            labels={instantTrendLabels}
            times={instantTrendTimes}
            windowMs={selectedInstantAxis.ms}
            toolbar={<AxisWindowControl value={instantAxisKey} pointCount={instantTrend.length} labels={instantTrendLabels} onChange={setInstantAxisKey} />}
            unit="W"
            accent="teal"
            showMaxMarker
          />
          <section className="panel trend-panel teal">
            <div className="panel-head">
              <div>
                <div className="history-title-row">
                  <span className={`history-mode-badge ${displayedLanMode.key}`}>{displayedLanMode.label}</span>
                  <h2>積算 {displayedLanMode.title}</h2>
                </div>
              </div>
              <strong>{formatKwhTotal(lanTotalKwh)}</strong>
            </div>
            <div className="mode-toolbar">
              {lanModes.map((mode) => (
                <button
                  className={mode.key === lanMode ? "active" : ""}
                  disabled={busy}
                  key={mode.key}
                  onClick={() => {
                    pauseHistoryRotation();
                    const nextDate = coerceDateForMode(lanDate, mode, deviceDate);
                    setLanMode(mode.key);
                    setLanDate(nextDate);
                    refreshLanCsv(mode.key, nextDate);
                  }}
                >
                  {mode.label}
                </button>
              ))}
            </div>
            <PeriodControls
              busy={busy}
              deviceDate={deviceDate}
              mode={selectedLanMode}
              value={lanDate}
              onChange={(nextDate) => {
                pauseHistoryRotation();
                setLanDate(nextDate);
                refreshLanCsv(lanMode, nextDate);
              }}
            />
            {selectedLanSeries?.fallback?.label ? (
              <p className="fallback-note">{selectedLanSeries.fallback.label}</p>
            ) : null}
            <Sparkline points={lanMainTrend} labels={lanMainLabels} showHoverLabel unit="kWh" accent="teal" />
          </section>
        </div>
        <div className="dashboard-column">
          <CircuitPanel
            title="回路別 瞬時電力"
            subtitle={instantSource ? `${instantSource.epc} ${instantSource.label}` : "瞬時電力リスト待ち"}
            rows={instantCircuits}
            series={instantCircuitSeries}
            labels={instantTrendLabels}
            unit="W"
            onSaveLabel={saveCircuitLabel}
            accent="teal"
            sortByValue
          />
          <section className="panel circuit-panel gold">
            <div className="panel-head compact">
              <div>
                <h2>回路別ランキング</h2>
                <p>選択期間内の積算を回路ごとに合計して、多い順に表示します。</p>
              </div>
              <strong>{formatRecordCount(lanRows.length, displayedLanMode, selectedLanSeries?.fallback)}</strong>
            </div>
            <MultiLineChart series={lanCircuitSeries} labels={lanMainLabels} unit="kWh" accent="gold" />
            <div className="circuit-chart compact-list">
              {latestLanCircuits.length ? latestLanCircuits.map((item) => (
                <div className="csv-row" key={`${item.index}-${item.raw}`}>
                  <span>#{item.index}</span>
                  <strong>{item.label}</strong>
                  <code>{formatNumber(item.value, "kWh")}</code>
                </div>
              )) : <div className="empty">選択中の履歴はまだありません。</div>}
            </div>
          </section>
        </div>
      </section>

      <section className="panel parameters-panel">
        <div className="panel-head">
          <div>
            <h2>詳細パラメータ</h2>
            <p>ECHONETで取得できるEPCを、説明・カテゴリ・単位・値つきで一覧化しています。</p>
          </div>
          <strong>{rows.length}</strong>
        </div>
        <ParameterTable rows={rows} />
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")).render(<App />);

function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}

function ActivityBanner({ task }) {
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (!task) {
      setElapsed(0);
      return undefined;
    }
    setElapsed(0);
    const timer = setInterval(() => {
      setElapsed(Math.max(0, Math.round((Date.now() - task.startedAt) / 1000)));
    }, 500);
    return () => clearInterval(timer);
  }, [task]);

  if (!task) return null;

  return (
    <div className="activity-banner" role="status" aria-live="polite">
      <Spinner />
      <strong>{task.label}</strong>
      <span>{elapsed > 0 ? `${elapsed}秒経過` : "開始しました"}</span>
      <i />
    </div>
  );
}

function SettingsDialog({ busy, draft, open, onChange, onClose, onSubmit }) {
  if (!open) return null;

  return (
    <div className="settings-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <form className="settings-dialog" onSubmit={onSubmit}>
        <div className="settings-head">
          <div>
            <span>設定</span>
            <h2>接続と概算料金</h2>
          </div>
          <button className="icon-button" type="button" aria-label="閉じる" onClick={onClose}>×</button>
        </div>
        <label>
          <span>スマートコスモIP</span>
          <input
            inputMode="decimal"
            pattern="^(\\d{1,3}\\.){3}\\d{1,3}$"
            placeholder="192.168.1.100"
            required
            value={draft.targetIp}
            onChange={(event) => onChange((current) => ({ ...current, targetIp: event.target.value }))}
          />
        </label>
        <label>
          <span>概算料金単価</span>
          <div className="unit-input">
            <input
              inputMode="decimal"
              min="0"
              step="0.01"
              type="number"
              value={draft.energyUnitPriceYen}
              onChange={(event) => onChange((current) => ({ ...current, energyUnitPriceYen: event.target.value }))}
            />
            <b>円/kWh</b>
          </div>
        </label>
        <p>0円/kWhにすると、積算カードの概算金額は非表示になります。保存内容はGit管理外のdataフォルダに置きます。</p>
        <div className="settings-actions">
          <button type="button" onClick={onClose} disabled={busy}>キャンセル</button>
          <button type="submit" disabled={busy}>{busy ? <Spinner /> : null}保存</button>
        </div>
      </form>
    </div>
  );
}

function mergeStateUpdate(current, incoming) {
  if (!incoming) return current;
  if (!current) return incoming;
  return {
    ...incoming,
    history: mergeHistories(current.history ?? [], incoming.history ?? [])
  };
}

function mergeReadingUpdate(current, payload) {
  if (!current) return current;
  const nextHistory = payload.historyReading
    ? compactClientHistory(pruneClientHistory([...(current.history ?? []), payload.historyReading]))
    : current.history;
  return {
    ...current,
    status: payload.status ?? current.status,
    warning: payload.warning ?? current.warning,
    lastError: payload.lastError,
    lastReading: payload.lastReading ?? current.lastReading,
    history: nextHistory
  };
}

function mergeLanCsvUpdate(current, lanCsv) {
  if (!current) return current;
  return {
    ...current,
    lanCsv
  };
}

function mergeHistories(currentHistory, incomingHistory) {
  if (!currentHistory.length) return incomingHistory;
  if (!incomingHistory.length) return currentHistory;
  const latestCurrentAt = new Date(currentHistory.at(-1)?.at ?? 0).getTime();
  const newerIncoming = incomingHistory.filter((reading) => {
    const at = new Date(reading?.at ?? 0).getTime();
    return Number.isFinite(at) && at > latestCurrentAt;
  });
  if (!newerIncoming.length) return currentHistory;
  const byAt = new Map(currentHistory.map((reading) => [reading.at, reading]));
  for (const reading of newerIncoming) {
    if (reading?.at) byAt.set(reading.at, reading);
  }
  return compactClientHistory(pruneClientHistory([...byAt.values()].sort((a, b) => new Date(a.at) - new Date(b.at))));
}

function pruneClientHistory(history) {
  const latestAt = history.at(-1)?.at ? new Date(history.at(-1).at).getTime() : Date.now();
  const since = latestAt - historyRetentionMs;
  return history
    .filter((reading) => {
      const at = reading.at ? new Date(reading.at).getTime() : 0;
      return Number.isFinite(at) && at >= since;
    });
}

function compactClientHistory(history) {
  if (history.length <= maxHistoryPoints) return history;
  return history.slice(-maxHistoryPoints);
}

function savedInstantAxisKey() {
  const saved = localStorage.getItem(instantAxisStorageKey);
  return instantAxisOptions.some((option) => option.key === saved) ? saved : "3h";
}

function Metric({ title, value, subValue, detail, tone = "", flashKey, badge }) {
  return (
    <div className={`metric ${tone}`}>
      <div className="metric-title-row">
        <span>{title}</span>
        {badge ? <span className={`history-mode-badge metric-badge ${badge.key}`}>{badge.label}</span> : null}
      </div>
      <strong className={flashKey ? "metric-flash" : ""} key={flashKey ?? value}>{value}</strong>
      {subValue ? <b className="metric-subvalue">{subValue}</b> : null}
      <small>{detail}</small>
    </div>
  );
}

function SignageClock({ status }) {
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  return (
    <div className="signage-clock">
      <strong>{clockLabel(now)}</strong>
      <span>{dateLongLabel(now)} / {status}</span>
    </div>
  );
}

function PowerMetric({ watts, previousWatts, readingAt, detail }) {
  const delta = Number.isFinite(watts) && Number.isFinite(previousWatts) ? watts - previousWatts : null;
  const trend = delta > 0 ? "up" : delta < 0 ? "down" : "flat";
  return (
    <div className={`metric power-metric good ${trend}`}>
      <div className="power-reading">
        <span>現在の使用電力</span>
        <strong className="power-value" key={readingAt ?? watts}>{formatNumber(watts, "W")}</strong>
        <div className="power-delta">
          <b>{trend === "up" ? "↑" : trend === "down" ? "↓" : "→"}</b>
          <span>{formatDeltaWatts(delta)}</span>
          <small>前回比</small>
        </div>
        <small>{detail}</small>
      </div>
      <AnalogMeter value={watts} max={3000} />
    </div>
  );
}

function AnalogMeter({ value, max }) {
  const safeValue = Number.isFinite(value) ? Math.max(0, Math.min(max, value)) : 0;
  const ratio = safeValue / max;
  const angle = -120 + ratio * 240;
  const needle = polarPoint(100, 104, 58, angle);
  const label = `${formatKwLabel(max)}kW`;
  return (
    <svg className="analog-meter" viewBox="0 0 200 130" role="img" aria-label="現在使用電力メーター">
      <path className="meter-arc low" d={arcPath(100, 104, 74, -120, -20)} />
      <path className="meter-arc mid" d={arcPath(100, 104, 74, -20, 55)} />
      <path className="meter-arc high" d={arcPath(100, 104, 74, 55, 120)} />
      {[-120, -60, 0, 60, 120].map((tickAngle, index) => {
        const outer = polarPoint(100, 104, 79, tickAngle);
        const inner = polarPoint(100, 104, index === 0 || index === 4 ? 62 : 67, tickAngle);
        return <line className="meter-tick" x1={inner.x} y1={inner.y} x2={outer.x} y2={outer.y} key={tickAngle} />;
      })}
      <text x="38" y="116">0</text>
      <text x="100" y="40" textAnchor="middle">{formatKwLabel(max / 2)}</text>
      <text x="162" y="116" textAnchor="end">{label}</text>
      <line className="meter-needle" x1="100" y1="104" x2={needle.x} y2={needle.y} />
      <circle className="meter-hub" cx="100" cy="104" r="7" />
    </svg>
  );
}

function TrendPanel({ title, subtitle, value, valueLabel, points, labels, times, windowMs, toolbar, unit, accent, showMaxMarker = false }) {
  return (
    <section className={`panel trend-panel ${accent}`}>
      <div className="panel-head">
        <div>
          <h2>{title}</h2>
          <p>{subtitle}</p>
        </div>
        <strong>{valueLabel ? <><span>{valueLabel}</span> {value}</> : value}</strong>
      </div>
      {toolbar}
      <Sparkline points={points} labels={labels} times={times} windowMs={windowMs} unit={unit} accent={accent} showMaxMarker={showMaxMarker} />
    </section>
  );
}

function AxisWindowControl({ value, pointCount, labels, onChange }) {
  const rangeLabel = labels.length >= 2 ? `${labels[0]} - ${labels.at(-1)} / ${pointCount}点` : `${pointCount}点`;
  return (
    <div className="axis-window-control">
      <span>横軸</span>
      <div>
        {instantAxisOptions.map((option) => (
          <button
            className={value === option.key ? "active" : ""}
            key={option.key}
            onClick={() => onChange(option.key)}
          >
            {option.label}
          </button>
        ))}
      </div>
      <small>{rangeLabel}</small>
    </div>
  );
}

function PollIntervalControl({ pollMs, busy, onChange }) {
  return (
    <div className="poll-control">
      <span>取込間隔</span>
      <div>
        {pollIntervalOptions.map((option) => (
          <button
            className={Math.round(pollMs) === option ? "active" : ""}
            disabled={busy}
            key={option}
            onClick={() => onChange(option)}
          >
            {option / 1000}s
          </button>
        ))}
      </div>
    </div>
  );
}

function PeriodControls({ busy, deviceDate, mode, value, onChange }) {
  const modeDate = inputDateForMode(value, mode, deviceDate);
  const year = Number(modeDate.slice(0, 4));
  const month = Number(modeDate.slice(5, 7));
  const availableYears = availableHistoryYears(deviceDate);
  const minDay = shiftInputDate(deviceDate, -31);

  if (mode.precision === "today" || mode.precision === "yesterday") {
    return (
      <div className="period-controls">
        <div>
          <span>表示期間</span>
          <strong>{dateDisplay(inputDateForMode(value, mode, deviceDate))}</strong>
        </div>
        <small>{mode.endpointLabel} / {mode.unitLabel}</small>
      </div>
    );
  }

  if (mode.precision === "day") {
    return (
      <div className="period-controls">
        <div>
          <span>表示期間</span>
          <strong>{dateDisplay(modeDate)}</strong>
        </div>
        <button aria-label="前日" disabled={busy || modeDate <= minDay} onClick={() => onChange(shiftInputDate(modeDate, -1))}>←</button>
        <input className="date-input" type="date" value={modeDate} onChange={(event) => onChange(event.target.value)} />
        <button aria-label="翌日" disabled={busy || modeDate >= deviceDate} onClick={() => onChange(shiftInputDate(modeDate, 1))}>→</button>
        <small>{mode.endpointLabel} / {mode.unitLabel}</small>
      </div>
    );
  }

  if (mode.precision === "month") {
    return (
      <div className="period-controls stack">
        <div className="period-row">
          <button aria-label="前月側" disabled={busy || year <= availableYears.at(-1) && month <= 1} onClick={() => onChange(shiftInputMonth(modeDate, -1))}>←</button>
          <strong>{year}年</strong>
          <button aria-label="翌月側" disabled={busy || monthKey(year, month) >= monthKeyFromInput(deviceDate)} onClick={() => onChange(shiftInputMonth(modeDate, 1))}>→</button>
          <small>{mode.endpointLabel} / {mode.unitLabel}</small>
        </div>
        <div className="month-grid">
          {Array.from({ length: 12 }, (_, index) => index + 1).map((item) => {
            const disabled = busy || isFutureMonth(year, item, deviceDate);
            return (
              <button
                className={item === month ? "active" : ""}
                disabled={disabled}
                key={item}
                onClick={() => onChange(setInputMonth(modeDate, item))}
              >
                {item}
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="period-controls stack">
      <div className="period-row">
        <strong>{year}年の月別積算</strong>
        <small>{mode.endpointLabel} / {mode.unitLabel}</small>
      </div>
      <div className="year-grid">
        {availableYears.map((item) => (
          <button
            className={item === year ? "active" : ""}
            disabled={busy}
            key={item}
            onClick={() => onChange(setInputYear(modeDate, item))}
          >
            {item}
          </button>
        ))}
      </div>
    </div>
  );
}

function CircuitPanel({ title, subtitle, rows, series, labels = [], unit, onSaveLabel, accent, sortByValue = false }) {
  const previousRanksRef = useRef(new Map());
  const maxValue = Math.max(1, ...rows.map((row) => Math.abs(row.value)));
  const total = rows.reduce((sum, row) => sum + row.value, 0);
  const orderedRows = sortByValue ? [...rows].sort((a, b) => Math.abs(b.value) - Math.abs(a.value)) : rows;
  const rankedRows = orderedRows.map((item, index) => {
    const rank = index + 1;
    const previousRank = previousRanksRef.current.get(item.index);
    const rankChange = previousRank ? previousRank - rank : 0;
    return { ...item, rank, rankChange };
  });

  useEffect(() => {
    previousRanksRef.current = new Map(rankedRows.map((item) => [item.index, item.rank]));
  }, [rankedRows]);

  return (
    <section className={`panel circuit-panel ${accent}`}>
      <div className="panel-head compact">
        <div>
          <h2>{title}</h2>
          <p>{subtitle}</p>
        </div>
        <strong>{formatNumber(total, unit)}</strong>
      </div>
      <MultiLineChart series={series} labels={labels} unit={unit} accent={accent} />
      <EqualizerGrid rows={rows} maxValue={maxValue} unit={unit} />
      <div className="circuit-chart">
        {orderedRows.length ? (
          rankedRows.map((item) => (
            <CircuitBar
              item={item}
              maxValue={maxValue}
              unit={unit}
              onSaveLabel={onSaveLabel}
              key={`${unit}-${item.index}-${item.rank}-${item.rankChange}`}
            />
          ))
        ) : (
          <div className="empty">まだ回路別データを取得できていません。</div>
        )}
      </div>
    </section>
  );
}

function EqualizerGrid({ rows, maxValue, unit }) {
  const byIndex = new Map(rows.map((row) => [row.index, row]));
  return (
    <div className="equalizer-grid" aria-label={`1-31 ${unit} equalizer`}>
      {Array.from({ length: 31 }, (_, index) => {
        const circuitIndex = index + 1;
        const row = byIndex.get(circuitIndex);
        const value = Math.abs(row?.value ?? 0);
        const height = Math.max(5, Math.round((value / maxValue) * 100));
        return (
          <div className="eq-cell" key={circuitIndex} title={`${circuitIndex}: ${formatNumber(row?.value ?? 0, unit)}`}>
            <div className="eq-fill" style={{ height: `${height}%` }} />
            <span>{circuitIndex}</span>
          </div>
        );
      })}
    </div>
  );
}

function CircuitBar({ item, maxValue, unit, onSaveLabel }) {
  const [draft, setDraft] = useState(item.label);
  const width = Math.max(2, Math.round((Math.abs(item.value) / maxValue) * 100));
  const rankClass = item.rankChange > 0 ? "rank-up" : item.rankChange < 0 ? "rank-down" : "";
  const rankMark = item.rankChange > 0 ? `↑${item.rankChange}` : item.rankChange < 0 ? `↓${Math.abs(item.rankChange)}` : "→";

  useEffect(() => {
    setDraft(item.label);
  }, [item.label]);

  return (
    <div className={`circuit-bar ${rankClass}`}>
      <div className="circuit-label-row">
        <span className="rank-badge">
          <b>{item.rank ?? item.index}</b>
          <i>{rankMark}</i>
        </span>
        <input
          aria-label={`Circuit ${item.index} label`}
          value={draft}
          onBlur={() => onSaveLabel(item.index, draft)}
          onChange={(event) => {
            setDraft(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        <strong>{formatNumber(item.value, unit)}</strong>
      </div>
      <div className="bar-track" aria-hidden="true">
        <div className="bar-fill" style={{ width: `${width}%` }} />
      </div>
    </div>
  );
}

function ParameterTable({ rows }) {
  return (
    <div className="parameter-table">
      <div className="parameter-row head">
        <span>EPC</span>
        <span>Parameter</span>
        <span>Value</span>
        <span>Description</span>
        <span>Raw</span>
      </div>
      {rows.map((row) => (
        <div className="parameter-row" key={`${row.epc}-${row.raw}-${row.pdc}`}>
          <span className="epc">{row.epc}</span>
          <span>
            <strong>{row.label}</strong>
            <small>{row.category} / {row.unit}</small>
          </span>
          <span>{displayPropertyValue(row)}</span>
          <span>{row.description}</span>
          <code>{row.raw || "no data"}</code>
        </div>
      ))}
    </div>
  );
}

function Sparkline({ points, labels = [], times = [], windowMs, showHoverLabel = true, unit, accent, showMaxMarker = false }) {
  const [hover, setHover] = useState(null);
  const width = 900;
  const chartHeight = labels.length ? 226 : 250;
  const height = labels.length ? 280 : 250;
  const path = pointsToPath(points, width, chartHeight, times, windowMs);
  const last = points.at(-1);
  const maxPoint = showMaxMarker ? maxPointMeta(points, width, chartHeight, times, windowMs) : null;
  const hoverValue = hover === null ? null : points[hover];
  const hoverLabel = showHoverLabel && hover !== null ? labels[hover] : null;
  const hoverX = hover === null || points.length <= 1 ? null : pointX(hover, points.length, width, times, windowMs);
  const ticks = axisTicks(labels, width);
  return (
    <svg
      className={`sparkline ${accent}`}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`${unit} trend`}
      onMouseLeave={() => setHover(null)}
      onMouseMove={(event) => setHover(pointIndexFromPointer(event, points.length, times, windowMs))}
    >
      <defs>
        <linearGradient id={`fill-${accent}`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity="0.24" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${path} L ${width} ${chartHeight} L 0 ${chartHeight} Z`} fill={`url(#fill-${accent})`} />
      <path className="sparkline-glow" d={path} fill="none" stroke="currentColor" strokeWidth="10" strokeLinecap="round" />
      <path d={path} fill="none" stroke="currentColor" strokeWidth="4" strokeLinecap="round" />
      {maxPoint ? (
        <g className="sparkline-max">
          <line className="sparkline-max-line" x1="0" x2={width} y1={maxPoint.y} y2={maxPoint.y} />
          <circle className="sparkline-max-dot" cx={maxPoint.x} cy={maxPoint.y} r="7" />
          <text className="sparkline-max-label" x={Math.min(width - 42, Math.max(42, maxPoint.x))} y={Math.max(20, maxPoint.y - 10)} textAnchor="middle">MAX</text>
        </g>
      ) : null}
      {!showMaxMarker && Number.isFinite(last) ? <text x={width - 12} y="28" textAnchor="end">{formatNumber(last, unit)}</text> : null}
      {ticks.length ? (
        <g className="axis-labels">
          <line x1="0" x2={width} y1={chartHeight + 6} y2={chartHeight + 6} />
          {ticks.map((tick) => (
            <text x={tick.x} y={chartHeight + 31} textAnchor={tick.anchor} key={`${tick.x}-${tick.label}`}>{tick.label}</text>
          ))}
        </g>
      ) : null}
      {Number.isFinite(hoverValue) && hoverX !== null ? (
        <g className="hover-marker">
          <line x1={hoverX} x2={hoverX} y1="12" y2={chartHeight + 6} />
          <rect x={Math.min(width - 178, Math.max(8, hoverX - 86))} y="42" width="170" height={hoverLabel ? 52 : 34} rx="6" />
          {hoverLabel ? <text x={Math.min(width - 93, Math.max(93, hoverX))} y="62" textAnchor="middle">{hoverLabel}</text> : null}
          <text x={Math.min(width - 93, Math.max(93, hoverX))} y={hoverLabel ? 82 : 65} textAnchor="middle">{formatNumber(hoverValue, unit)}</text>
        </g>
      ) : null}
    </svg>
  );
}

function MultiLineChart({ series, labels = [], unit, accent }) {
  const [hover, setHover] = useState(null);
  const width = 900;
  const height = labels.length ? 260 : 230;
  const plot = labels.length
    ? { left: 58, top: 16, width: 822, height: 184 }
    : { left: 0, top: 0, width, height };
  const allValues = series.flatMap((line) => line.points);
  const scale = autoValueScale(allValues);
  const yTicks = labels.length ? valueAxisTicks(scale.min, scale.max, unit) : [];
  const xTicks = labels.length ? axisTicks(labels, plot.width) : [];
  const colors = ["#9cff00", "#ff7a1a", "#c86bff", "#00d7ff", "#ffd12a"];
  const hoverLineValues = hover === null ? [] : series
    .map((line, index) => ({ ...line, color: colors[index % colors.length], value: line.points[hover] }))
    .filter((line) => Number.isFinite(line.value));
  const maxLength = Math.max(0, ...series.map((line) => line.points.length));
  const hoverLabel = hover === null ? null : labels[hover];
  const hoverX = hover === null || maxLength <= 1 ? null : plot.left + (hover / (maxLength - 1)) * plot.width;

  return (
    <div className={`multi-chart ${accent} ${labels.length ? "with-axis" : ""}`}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Circuit ${unit} trend lines`}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(event) => setHover(pointIndexFromPointerInPlot(event, maxLength, plot))}
      >
        {labels.length ? (
          <g className="multi-axis">
            {yTicks.map((tick) => (
              <g key={tick.value}>
                <line x1={plot.left} x2={plot.left + plot.width} y1={valueToY(tick.value, plot, scale.min, scale.max)} y2={valueToY(tick.value, plot, scale.min, scale.max)} />
                <text x={plot.left - 10} y={valueToY(tick.value, plot, scale.min, scale.max) + 4} textAnchor="end">{tick.label}</text>
              </g>
            ))}
            <line className="axis-main" x1={plot.left} x2={plot.left + plot.width} y1={plot.top + plot.height} y2={plot.top + plot.height} />
            <line className="axis-main" x1={plot.left} x2={plot.left} y1={plot.top} y2={plot.top + plot.height} />
            {xTicks.map((tick) => (
              <text x={plot.left + tick.x} y={plot.top + plot.height + 32} textAnchor={tick.anchor} key={`${tick.x}-${tick.label}`}>{tick.label}</text>
            ))}
            <text className="axis-unit" x={plot.left - 6} y={plot.top - 4} textAnchor="end">{unit}</text>
          </g>
        ) : null}
        {series.map((line, index) => (
          <path
            d={pointsToPathScaled(line.points, plot, scale.min, scale.max)}
            fill="none"
            stroke={colors[index % colors.length]}
            strokeWidth="3"
            strokeLinecap="round"
            key={line.index}
          />
        ))}
        {hoverX !== null && hoverLineValues.length ? (
          <g className="hover-marker">
            <line x1={hoverX} x2={hoverX} y1={plot.top} y2={plot.top + plot.height} />
            <rect x={Math.min(width - 208, Math.max(8, hoverX - 102))} y="14" width="200" height={Math.min(158, 48 + hoverLineValues.length * 20)} rx="6" />
            {hoverLabel ? (
              <text className="hover-period" x={Math.min(width - 196, Math.max(20, hoverX - 90))} y="36">
                {hoverLabel}
              </text>
            ) : null}
            {hoverLineValues.slice(0, 5).map((line, index) => (
              <text x={Math.min(width - 196, Math.max(20, hoverX - 90))} y={(hoverLabel ? 62 : 42) + index * 20} key={line.index}>
                #{line.index} {formatNumber(line.value, unit)}
              </text>
            ))}
          </g>
        ) : null}
      </svg>
      <div className="series-legend">
        {series.map((line, index) => (
          <span key={line.index}>
            <i style={{ background: colors[index % colors.length] }} />
            #{line.index} {line.label}
          </span>
        ))}
      </div>
    </div>
  );
}

function makeCircuitRows(source, labels, unit) {
  const values = source?.list?.values ?? [];
  return values.map((item) => ({
    ...item,
    value: normalizeCircuitValue(Number.isFinite(item.signed) ? item.signed : Number.isFinite(item.unsigned) ? item.unsigned : 0, unit),
    label: labels[String(item.index)] ?? `Circuit ${item.index}`,
    unit
  }));
}

function buildCircuitSeries(history, summaryKey, currentRows) {
  const topRows = [...currentRows]
    .filter((row) => Math.abs(row.value) > 0)
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
    .slice(0, 5);
  return topRows.map((row) => ({
    index: row.index,
    label: row.label,
    points: history
      .map((reading) => {
        const item = reading.summary?.[summaryKey]?.list?.values?.find((value) => value.index === row.index);
        const value = Number.isFinite(item?.signed) ? item.signed : Number.isFinite(item?.unsigned) ? item.unsigned : null;
        return normalizeCircuitValue(value, row.unit);
      })
      .filter((value) => Number.isFinite(value))
  })).filter((line) => line.points.length > 1 && line.points.some((value) => value !== 0));
}

function buildLanCircuitSeries(rows, labels) {
  const top = aggregateLanCircuits(rows, labels)
    .slice(0, 5);
  return top.map((item) => ({
    index: item.index,
    label: item.label,
    points: rows
      .map((row) => row.circuits.find((circuit) => circuit.index === item.index)?.kwh)
      .filter(Number.isFinite)
  })).filter((line) => line.points.length > 1);
}

function buildLanTrendLabels(rows, mode, seriesDate) {
  const labels = rows
    .filter((row) => Number.isFinite(whToKwh(row.mainPlusWh)))
    .map((row, index) => {
      if (row.sourceGranularity === "month") return "月合計";
      if (mode.precision === "month") return dayOnlyLabel(row.datetime, index);
      if (mode.precision === "year") return monthOnlyLabel(row.datetime, index);
      return shortTimeLabel(row.datetime);
    });
  const uniqueLabels = new Set(labels);
  if (mode.precision === "month" && uniqueLabels.size <= 1) {
    return labels.map((_, index) => `${index + 1}日`);
  }
  if (mode.precision === "year" && uniqueLabels.size <= 1) {
    return labels.map((_, index) => `${index + 1}月`);
  }
  return labels;
}

function latestLanCircuitRows(rows, labels) {
  return aggregateLanCircuits(rows, labels).slice(0, 12);
}

function aggregateLanCircuits(rows, labels) {
  const totals = new Map();
  for (const row of rows) {
    for (const circuit of row.circuits ?? []) {
      if (!Number.isFinite(circuit.kwh) || circuit.kwh <= 0) continue;
      const current = totals.get(circuit.index) ?? {
        index: circuit.index,
        label: labels[String(circuit.index)] ?? circuit.column,
        raw: "sum",
        value: 0
      };
      current.value += circuit.kwh;
      totals.set(circuit.index, current);
    }
  }
  return [...totals.values()].sort((a, b) => b.value - a.value);
}

function previousInstantValue(history, latestAt) {
  if (!history.length) return null;
  const candidates = latestAt ? history.filter((reading) => reading.at !== latestAt) : history.slice(0, -1);
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const value = candidates[index]?.summary?.likelyPower?.value ?? candidates[index]?.summary?.likelyPower?.unsigned;
    if (Number.isFinite(value)) return value;
  }
  return null;
}

function filterHistoryByWindow(history, windowMs) {
  if (!windowMs || history.length <= 1) return history;
  const latestAt = history.at(-1)?.at ? new Date(history.at(-1).at).getTime() : Date.now();
  const since = latestAt - windowMs;
  const filtered = history.filter((reading) => new Date(reading.at).getTime() >= since);
  return filtered.length >= 2 ? filtered : history.slice(-2);
}

function sampleHistory(history, maxPoints) {
  if (history.length <= maxPoints) return history;
  const result = [];
  const step = (history.length - 1) / (maxPoints - 1);
  for (let index = 0; index < maxPoints; index += 1) {
    result.push(history[Math.round(index * step)]);
  }
  return result;
}

function historyPointSeries(history, getter) {
  return history
    .map((reading) => ({ value: getter(reading), label: shortTimeLabel(reading.at), at: new Date(reading.at).getTime() }))
    .filter((point) => Number.isFinite(point.value));
}

function axisTicks(labels, width) {
  if (!labels.length) return [];
  const indexes = labels.length <= 2
    ? labels.map((_, index) => index)
    : [0, Math.floor((labels.length - 1) / 2), labels.length - 1];
  return [...new Set(indexes)].map((index) => ({
    label: labels[index],
    x: labels.length === 1 ? width / 2 : (index / (labels.length - 1)) * width,
    anchor: index === 0 ? "start" : index === labels.length - 1 ? "end" : "middle"
  }));
}

function pointsToPath(points, width, height, times = [], windowMs) {
  const values = points.length ? points : [0, 0];
  const min = Math.min(...values);
  const max = Math.max(...values);
  return values
    .map((value, index) => {
      const x = pointX(index, values.length, width, times, windowMs);
      const y = height - ((value - min) / (max - min || 1)) * (height - 38) - 18;
      return `${index === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(" ");
}

function pointX(index, count, width, times = [], windowMs) {
  const domain = timeWindowDomain(times, windowMs);
  if (!domain) return count === 1 ? width : (index / (count - 1)) * width;
  const time = times[index];
  if (!Number.isFinite(time)) return count === 1 ? width : (index / (count - 1)) * width;
  const ratio = (time - domain.start) / (domain.end - domain.start || 1);
  return Math.min(width, Math.max(0, ratio * width));
}

function timeWindowDomain(times = [], windowMs) {
  const numeric = times.filter(Number.isFinite);
  if (!numeric.length || !windowMs) return null;
  const end = numeric.at(-1);
  return { start: end - windowMs, end };
}

function maxFinite(values) {
  const numeric = values.filter(Number.isFinite);
  return numeric.length ? Math.max(...numeric) : null;
}

function maxPointMeta(points, width, height, times = [], windowMs) {
  const numeric = points
    .map((value, index) => ({ value, index }))
    .filter((point) => Number.isFinite(point.value));
  if (!numeric.length) return null;
  const maxValue = Math.max(...numeric.map((point) => point.value));
  const point = numeric.find((item) => item.value === maxValue);
  const minValue = Math.min(...numeric.map((item) => item.value));
  const x = pointX(point.index, points.length, width, times, windowMs);
  const y = height - ((point.value - minValue) / (maxValue - minValue || 1)) * (height - 38) - 18;
  return { ...point, x, y };
}

function pointsToPathScaled(points, plot, min, max) {
  const values = points.length ? points : [0, 0];
  return values
    .map((value, index) => {
      const x = plot.left + (values.length === 1 ? plot.width : (index / (values.length - 1)) * plot.width);
      const y = valueToY(value, plot, min, max);
      return `${index === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(" ");
}

function valueToY(value, plot, min, max) {
  return plot.top + plot.height - ((value - min) / (max - min || 1)) * (plot.height - 18) - 9;
}

function valueAxisTicks(min, max, unit) {
  return [min, min + (max - min) / 2, max].map((value) => ({
    value,
    label: compactAxisValue(value, unit)
  }));
}

function autoValueScale(values) {
  const numeric = values.filter(Number.isFinite);
  if (!numeric.length) return { min: 0, max: 1 };
  const minValue = Math.min(...numeric);
  const maxValue = Math.max(...numeric);
  if (minValue === maxValue) {
    const padding = Math.max(1, Math.abs(maxValue) * 0.08);
    return { min: maxValue - padding, max: maxValue + padding };
  }
  const padding = (maxValue - minValue) * 0.12;
  return {
    min: minValue >= 0 ? Math.max(0, minValue - padding) : minValue - padding,
    max: maxValue + padding
  };
}

function compactAxisValue(value, unit) {
  const options = value >= 100 ? { maximumFractionDigits: 0 } : value >= 10 ? { maximumFractionDigits: 1 } : { maximumFractionDigits: 2 };
  return `${new Intl.NumberFormat("ja-JP", options).format(value)}`;
}

function pointIndexFromPointer(event, count, times = [], windowMs) {
  if (!count) return null;
  const rect = event.currentTarget.getBoundingClientRect();
  const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  const domain = timeWindowDomain(times, windowMs);
  if (domain) {
    const pointerTime = domain.start + ratio * (domain.end - domain.start);
    let nearest = 0;
    let nearestDistance = Infinity;
    times.forEach((time, index) => {
      if (!Number.isFinite(time)) return;
      const distance = Math.abs(time - pointerTime);
      if (distance < nearestDistance) {
        nearest = index;
        nearestDistance = distance;
      }
    });
    return nearest;
  }
  return Math.min(count - 1, Math.max(0, Math.round(ratio * (count - 1))));
}

function pointIndexFromPointerInPlot(event, count, plot) {
  if (!count) return null;
  const rect = event.currentTarget.getBoundingClientRect();
  const plotLeft = (plot.left / 900) * rect.width;
  const plotWidth = (plot.width / 900) * rect.width;
  const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left - plotLeft) / plotWidth));
  return Math.min(count - 1, Math.max(0, Math.round(ratio * (count - 1))));
}

function polarPoint(cx, cy, radius, angleDegrees) {
  const radians = (angleDegrees - 90) * Math.PI / 180;
  return {
    x: cx + radius * Math.cos(radians),
    y: cy + radius * Math.sin(radians)
  };
}

function arcPath(cx, cy, radius, startAngle, endAngle) {
  const start = polarPoint(cx, cy, radius, startAngle);
  const end = polarPoint(cx, cy, radius, endAngle);
  const largeArc = endAngle - startAngle <= 180 ? 0 : 1;
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${radius} ${radius} 0 ${largeArc} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

function displayPropertyValue(row) {
  if (row.pdc === 0) return "no data";
  if (row.status) return row.status;
  if (row.map) return `${row.map.length} props`;
  if (row.list?.values?.length) return `${row.list.values.length} items`;
  if (Number.isFinite(row.value)) return row.unit && row.unit !== "raw" && row.unit !== "code" ? `${row.value} ${row.unit}` : row.value;
  if (Number.isFinite(row.unsigned)) return row.unsigned;
  return "-";
}

function formatNumber(value, unit) {
  if (!Number.isFinite(value)) return "--";
  const options = unit === "kWh" ? { maximumFractionDigits: 2 } : {};
  return `${new Intl.NumberFormat("ja-JP", options).format(value)} ${unit}`;
}

function formatKwhTotal(value) {
  if (!Number.isFinite(value)) return "--";
  return `${new Intl.NumberFormat("ja-JP", {
    maximumSignificantDigits: 4
  }).format(value)} kWh`;
}

function formatEstimatedYen(kwh, energyUnitPriceYen) {
  if (!Number.isFinite(kwh) || !Number.isFinite(energyUnitPriceYen) || energyUnitPriceYen <= 0) return null;
  const yen = Math.round(kwh * energyUnitPriceYen);
  return `概算 ${new Intl.NumberFormat("ja-JP", {
    style: "currency",
    currency: "JPY",
    maximumFractionDigits: 0
  }).format(yen)}`;
}

function formatRecordCount(count, mode, fallback) {
  if (fallback?.fromKind === "month") return "月合計";
  if (!count) return "--";
  return `${new Intl.NumberFormat("ja-JP").format(count)}${recordCountUnit(mode)}`;
}

function recordCountUnit(mode) {
  if (mode.precision === "month") return "日";
  if (mode.precision === "year") return "か月";
  return "コマ";
}

function historyRecordDetail(rows, mode) {
  const range = historyRecordRange(rows, mode);
  return range ? `${range} / ${mode.unitLabel}` : mode.unitLabel;
}

function csvAccumulationDetail(rows, mode, fallback) {
  const range = historyRecordRange(rows, mode);
  const detail = range ? `${mode.title} / ${range}` : mode.title;
  return fallback?.label ? `${detail} / ${fallback.label}` : detail;
}

function historyModeDescription(mode) {
  if (mode.precision === "today") return "今日の30分ごとの積算";
  if (mode.precision === "yesterday") return "昨日の30分ごとの積算";
  if (mode.precision === "day") return "指定日の30分ごとの積算";
  if (mode.precision === "month") return "選択月を日別に集計";
  if (mode.precision === "year") return "選択年を月別に集計";
  return mode.unitLabel;
}

function historyRecordRange(rows, mode) {
  const datedRows = rows.filter((row) => row.datetime);
  if (!datedRows.length) return "";
  const first = datedRows[0].datetime;
  const last = datedRows.at(-1).datetime;
  if (mode.precision === "month") return `${monthDayLabel(first)}-${monthDayLabel(last)}`;
  if (mode.precision === "year") return `${yearMonthLabel(first)}-${yearMonthLabel(last)}`;
  return `${shortTimeLabel(first)}-${shortTimeLabel(last)}`;
}

function formatDeltaWatts(value) {
  if (!Number.isFinite(value)) return "-- W";
  const abs = Math.abs(Math.round(value));
  return `${new Intl.NumberFormat("ja-JP").format(abs)} W`;
}

function formatKwLabel(value) {
  return new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 1 }).format(value / 1000);
}

function formatLargeEnergy(value) {
  if (!Number.isFinite(value)) return "--";
  return `${new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 1 }).format(value / 1000)} kWh`;
}

function normalizeCircuitValue(value, unit) {
  if (!Number.isFinite(value)) return 0;
  return unit === "kWh" ? value / 1000 : value;
}

function whToKwh(value) {
  return Number.isFinite(value) ? value / 1000 : value;
}

function timeLabel(iso) {
  return new Intl.DateTimeFormat("ja-JP", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).format(new Date(iso));
}

function clockLabel(date) {
  return new Intl.DateTimeFormat("ja-JP", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).format(date);
}

function dateLongLabel(date) {
  return new Intl.DateTimeFormat("ja-JP", {
    month: "long",
    day: "numeric",
    weekday: "short"
  }).format(date);
}

function shortTimeLabel(iso) {
  if (!iso) return "--:--";
  return new Intl.DateTimeFormat("ja-JP", {
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(iso));
}

function monthDayLabel(iso) {
  if (!iso) return "--/--";
  return new Intl.DateTimeFormat("ja-JP", {
    month: "numeric",
    day: "numeric"
  }).format(new Date(iso));
}

function dayOnlyLabel(iso, index = 0) {
  if (!iso) return `${index + 1}日`;
  return new Intl.DateTimeFormat("ja-JP", {
    day: "numeric"
  }).format(new Date(iso));
}

function yearMonthLabel(iso) {
  if (!iso) return "----/--";
  return new Intl.DateTimeFormat("ja-JP", {
    year: "numeric",
    month: "numeric"
  }).format(new Date(iso));
}

function monthOnlyLabel(iso, index = 0) {
  if (!iso) return `${index + 1}月`;
  return new Intl.DateTimeFormat("ja-JP", {
    month: "numeric"
  }).format(new Date(iso));
}

function todayInputValue() {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function deviceInputValue(value) {
  if (!value || value.length < 8) return null;
  return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
}

function dateForMode(inputDate, mode) {
  const normalized = inputDateForMode(inputDate, mode, todayInputValue()).replaceAll("-", "");
  if (mode.precision === "today") return todayInputValue().replaceAll("-", "");
  if (mode.precision === "yesterday") return shiftedInputValue(-1).replaceAll("-", "");
  if (mode.precision === "day") return normalized;
  if (mode.precision === "month") return normalized.slice(0, 6);
  if (mode.precision === "year") return normalized.slice(0, 4);
  return undefined;
}

function seriesDateLabel(series, inputDate, mode) {
  const value = series?.date ?? dateForMode(inputDate, mode);
  if (!value) return "date-free";
  if (value.length === 8) return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
  if (value.length === 6) return `${value.slice(0, 4)}-${value.slice(4, 6)}`;
  return value;
}

function shiftedInputValue(offsetDays) {
  const date = new Date();
  date.setDate(date.getDate() + offsetDays);
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(date);
}

function inputDateForMode(inputDate, mode, deviceDate) {
  if (mode.precision === "today") return todayInputValue();
  if (mode.precision === "yesterday") return shiftedInputValue(-1);
  if (/^\d{4}-\d{2}-\d{2}$/.test(inputDate)) return inputDate;
  return deviceDate;
}

function coerceDateForMode(inputDate, mode, deviceDate) {
  const date = inputDateForMode(inputDate, mode, deviceDate);
  if (mode.precision === "day") {
    const minDay = shiftInputDate(deviceDate, -31);
    if (date < minDay || date > deviceDate) return deviceDate;
  }
  if (mode.precision === "month") {
    const current = monthKeyFromInput(date);
    if (current > monthKeyFromInput(deviceDate)) return deviceDate;
  }
  if (mode.precision === "year") {
    const years = availableHistoryYears(deviceDate);
    if (!years.includes(Number(date.slice(0, 4)))) return `${years[0]}-01-01`;
  }
  return date;
}

function modeKeyForSeries(series) {
  return lanModeForSeries(series)?.key ?? null;
}

function displayModeForSeries(series, selectedMode, inputDate) {
  if (!series) return null;
  const selectedDate = dateForMode(inputDate, selectedMode);
  if (series.kind === selectedMode.apiKind && (!selectedDate || series.date === selectedDate)) {
    return selectedMode;
  }
  return lanModeForSeries(series);
}

function lanModeForSeries(series) {
  if (!series) return null;
  if (series.kind === "halfHour") {
    const today = todayInputValue().replaceAll("-", "");
    const yesterday = shiftedInputValue(-1).replaceAll("-", "");
    const key = series.date === today ? "today" : series.date === yesterday ? "yesterday" : "date30";
    return lanModes.find((mode) => mode.key === key) ?? null;
  }
  const key = series.kind === "day" ? "month" : series.kind === "month" ? "year" : null;
  return key ? lanModes.find((mode) => mode.key === key) ?? null : null;
}

function inputFromSeriesDate(value) {
  if (!value) return todayInputValue();
  if (value.length === 8) return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
  if (value.length === 6) return `${value.slice(0, 4)}-${value.slice(4, 6)}-01`;
  if (value.length === 4) return `${value}-01-01`;
  return todayInputValue();
}

function shiftInputDate(inputDate, offsetDays) {
  const date = new Date(`${inputDate}T00:00:00+09:00`);
  date.setDate(date.getDate() + offsetDays);
  return formatInputDate(date);
}

function setInputMonth(inputDate, month) {
  const date = new Date(`${inputDate}T00:00:00+09:00`);
  date.setMonth(month - 1);
  const lastDay = new Date(date.getFullYear(), month, 0).getDate();
  date.setDate(Math.min(date.getDate(), lastDay));
  return formatInputDate(date);
}

function shiftInputMonth(inputDate, offsetMonths) {
  const date = new Date(`${inputDate}T00:00:00+09:00`);
  date.setDate(1);
  date.setMonth(date.getMonth() + offsetMonths);
  return formatInputDate(date);
}

function setInputYear(inputDate, year) {
  const date = new Date(`${inputDate}T00:00:00+09:00`);
  date.setFullYear(year);
  return formatInputDate(date);
}

function formatInputDate(date) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(date);
}

function availableHistoryYears(deviceDate) {
  const year = Number(deviceDate.slice(0, 4));
  return [year, year - 1, year - 2].filter(Number.isFinite);
}

function isFutureMonth(year, month, deviceDate) {
  const deviceYear = Number(deviceDate.slice(0, 4));
  const deviceMonth = Number(deviceDate.slice(5, 7));
  return year > deviceYear || (year === deviceYear && month > deviceMonth);
}

function monthKey(year, month) {
  return year * 12 + month;
}

function monthKeyFromInput(inputDate) {
  return monthKey(Number(inputDate.slice(0, 4)), Number(inputDate.slice(5, 7)));
}

function dateDisplay(inputDate) {
  return inputDate.replaceAll("-", "/");
}

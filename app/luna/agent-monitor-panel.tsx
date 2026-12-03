import type { LunaFeed, RuntimeStatus } from "../../lib/luna-client";
import styles from "./agent-monitor.module.css";

type Props = {
  feed: LunaFeed | null;
  runtime: RuntimeStatus | null;
};

function n(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function numberText(value: unknown): string {
  const parsed = n(value);
  return parsed === null ? "—" : parsed.toLocaleString("en-US");
}

function money(value: unknown): string {
  const parsed = n(value);
  return parsed === null ? "—" : "฿" + new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(parsed);
}

function stamp(value: unknown): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Bangkok",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
}

function label(value: unknown): string {
  return typeof value === "string" && value.length ? value.replaceAll("_", " ") : "UNKNOWN";
}

function tone(value: unknown): "good" | "warn" | "neutral" {
  const status = String(value ?? "UNKNOWN").toUpperCase();
  if (status === "PAPER_SAFE_CONTROLS") return "good";
  if (/STALE|BLOCKED|NO_|UNKNOWN|PARTIAL|UNAVAILABLE|FAILED|MISSING/.test(status)) return "warn";
  if (/READY|VERIFIED|LEDGER_READABLE|RECENT|DECISIONS_PRESENT|CONFIGURED/.test(status)) return "good";
  return "neutral";
}

export default function AgentMonitorPanel({ feed, runtime }: Props) {
  const monitor = (feed?.agent_monitor ?? {}) as Record<string, any>;
  const paper = (feed?.paper_live ?? runtime?.paper_live ?? runtime?.runtime ?? runtime?.runtime_status ?? {}) as Record<string, any>;
  const portfolio = (feed?.portfolio ?? runtime?.portfolio ?? {}) as Record<string, any>;
  const equitySnapshot = (feed?.paper_equity ?? monitor.equity ?? {}) as Record<string, any>;
  const history = (feed?.equity_history ?? []).slice(0, 5);
  const scanner = monitor.scanner ?? {};
  const feedGuard = monitor.feed_guard ?? {};
  const bars = monitor.bar_builder ?? {};
  const quality = monitor.quality_gate ?? {};
  const sizer = monitor.sizer ?? {};
  const executor = monitor.executor ?? {};
  const logger = monitor.logger ?? {};
  const equityAgent = monitor.equity ?? equitySnapshot;

  const runtimeFresh = paper.runtime_fresh === true;
  const portfolioComplete =
    runtimeFresh &&
    portfolio.data_status === "RUNTIME_RECENT" &&
    typeof portfolio.valuation_status === "string" &&
    portfolio.valuation_status.startsWith("COMPLETE_") &&
    n(portfolio.cash) !== null &&
    n(portfolio.market_value) !== null;
  const currentEquity = portfolioComplete
    ? Number(portfolio.cash) + Number(portfolio.market_value)
    : null;
  const lastConfirmedEquity = n(equitySnapshot.equity);
  const liveLocked = monitor.live_execution_allowed === false;
  const paperOnly = monitor.paper_only === true;

  const agents = [
    {
      id: "scanner",
      name: "SCANNER",
      title: "SET / mai universe",
      status: scanner.status,
      metric: numberText(scanner.active_universe),
      detail: `SET ${numberText(scanner.active_set)} · mai ${numberText(scanner.active_mai)}`,
    },
    {
      id: "rug-check",
      name: "RUG CHECK",
      title: "Feed & Quality Gate",
      status: quality.status,
      metric: `BUY ${numberText(quality.buy_candidates)} · SELL ${numberText(quality.sell_candidates)}`,
      detail: `${label(feedGuard.status)} · ${numberText(feedGuard.verified_symbols)} verified books · ${feedGuard.coverage_pct == null ? "—" : Number(feedGuard.coverage_pct).toFixed(1) + "%"}`,
    },
    {
      id: "sizer",
      name: "SIZER",
      title: "Risk & position sizing",
      status: sizer.status,
      metric: sizer.max_order_notional == null ? "—" : money(sizer.max_order_notional) + " / order",
      detail: sizer.max_daily_loss == null ? "Daily loss cap unavailable" : `Daily loss cap ${money(sizer.max_daily_loss)} · turnover ${money(sizer.max_daily_turnover)}`,
    },
    {
      id: "executor",
      name: "EXECUTOR",
      title: "Paper order engine",
      status: executor.status,
      metric: numberText(executor.orders_total) + " orders",
      detail: `${numberText(executor.open_positions)} open positions · ${label(executor.runtime_status)}`,
    },
    {
      id: "logger",
      name: "LOGGER",
      title: "Decision & fill ledger",
      status: logger.status,
      metric: numberText(logger.fills_recorded) + " fills",
      detail: `${numberText(logger.decisions_recorded)} retained decisions · ${numberText(logger.orders_total)} orders`,
    },
    {
      id: "equity",
      name: "EQUITY",
      title: "Balance & drawdown",
      status: equityAgent.status,
      metric: lastConfirmedEquity === null ? "—" : money(lastConfirmedEquity),
      detail: equitySnapshot.as_of ? "As of " + stamp(equitySnapshot.as_of) : "No saved snapshot",
    },
  ];

  return (
    <section className={styles.section} data-testid="luna-agent-monitor" aria-labelledby="luna-agent-monitor-title">
      <div className={styles.header}>
        <div>
          <div className={styles.eyebrow}>LUNA MULTI-AGENT ORCHESTRATION</div>
          <h2 id="luna-agent-monitor-title">Agent Control Room</h2>
          <p>สถานะของแต่ละ Agent อ้างอิงจากหลักฐานที่ API ส่งกลับมา ไม่ใช้ Heartbeat เพียงอย่างเดียวเป็นตัวตัดสินความพร้อม</p>
        </div>
        <div className={styles.safety}>
          <span className={paperOnly && liveLocked ? styles.good : styles.warn}>
            {paperOnly && liveLocked ? "PAPER ONLY · LIVE LOCKED" : "EXECUTION SAFETY UNKNOWN"}
          </span>
          <small>Updated {stamp(monitor.generated_at)}</small>
        </div>
      </div>

      <div className={styles.grid}>
        {agents.map((agent) => (
          <article className={styles.agent} key={agent.id}>
            <div className={styles.agentTop}>
              <span className={styles.agentName}>{agent.name}</span>
              <span className={styles.status + " " + styles[tone(agent.status)]}>{label(agent.status)}</span>
            </div>
            <strong className={styles.agentTitle}>{agent.title}</strong>
            <div className={styles.metric}>{agent.metric}</div>
            <small className={styles.detail}>{agent.detail}</small>
          </article>
        ))}
      </div>

      <div className={styles.flow}>
        <span>LIVE FLOW</span>
        <strong>VERIFIED FEED</strong><i>→</i>
        <strong>15M TRADE BAR</strong><i>→</i>
        <strong>QUALITY GATE</strong><i>→</i>
        <strong>RISK SIZER</strong><i>→</i>
        <strong>PAPER EXEC</strong><i>→</i>
        <strong>LEDGER / EQUITY</strong>
      </div>
      <div className={styles.provenance}>
        <span>Last verified bar: {stamp(bars.latest_bar_end)}</span>
        <span>Trade events: {numberText(bars.trade_ticks)}</span>
        <span>Book ticks: {numberText(bars.verified_book_ticks)}</span>
        <span>Live money: {liveLocked ? "LOCKED" : "NOT VERIFIED"}</span>
      </div>

      <div className={styles.account}>
        <div className={styles.accountHeader}>
          <div>
            <div className={styles.eyebrow}>PAPER ACCOUNT · THAI EQUITIES</div>
            <h3>Balance & Equity</h3>
            <p>Current valuation is shown only from a recent, complete runtime portfolio. Historical snapshots are labelled separately.</p>
          </div>
          <span className={paperOnly ? styles.good : styles.warn}>{paperOnly ? "SIMULATION ONLY" : "PAPER MODE UNVERIFIED"}</span>
        </div>

        <div className={styles.accountGrid}>
          <div><span>INITIAL CAPITAL</span><strong>{money(paper.initial_capital)}</strong></div>
          <div><span>RUNTIME CASH</span><strong>{runtimeFresh ? money(paper.cash) : "—"}</strong></div>
          <div><span>AVAILABLE CASH</span><strong>{runtimeFresh ? money(paper.available_cash) : "—"}</strong></div>
          <div><span>RESERVED CASH</span><strong>{runtimeFresh ? money(paper.reserved_cash) : "—"}</strong></div>
          <div><span>VERIFIED MARKET VALUE</span><strong>{portfolioComplete ? money(portfolio.market_value) : "—"}</strong></div>
          <div><span>CURRENT EQUITY</span><strong>{currentEquity === null ? "—" : money(currentEquity)}</strong></div>
          <div><span>REALIZED P&amp;L</span><strong>{portfolioComplete && n(portfolio.realized_pnl) !== null ? money(portfolio.realized_pnl) : "—"}</strong></div>
          <div><span>OPEN POSITIONS</span><strong>{numberText(executor.open_positions)}</strong></div>
        </div>

        <div className={styles.snapshot}>
          <div>
            <span>LAST CONFIRMED EQUITY SNAPSHOT</span>
            <strong>{lastConfirmedEquity === null ? "—" : money(lastConfirmedEquity)}</strong>
            <small>{equitySnapshot.as_of ? "As of " + stamp(equitySnapshot.as_of) : "No saved equity snapshot"}</small>
          </div>
          <span className={styles.status + " " + styles[tone(equitySnapshot.status)]}>{label(equitySnapshot.status)}</span>
        </div>
        <div className={styles.note}>
          Equity snapshot ย้อนหลังไม่ใช่มูลค่าปัจจุบัน หากไม่มีข้อมูลราคา/พอร์ตที่สดและครบถ้วน ช่อง Current Equity จะไม่แสดงตัวเลข
        </div>

        {history.length > 0 && (
          <div className={styles.history}>
            <div className={styles.historyTitle}>RECENT SAVED EQUITY</div>
            {history.map((row, index) => (
              <div className={styles.historyRow} key={String(row.ts ?? index)}>
                <span>{stamp(row.ts)}</span>
                <strong>{money(row.equity)}</strong>
                <small>Drawdown {row.drawdown_pct == null ? "—" : Number(row.drawdown_pct).toFixed(2) + "%"}</small>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

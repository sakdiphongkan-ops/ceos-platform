"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import type { LunaHistoricalBar } from "../../lib/luna-client";
import {
  ArrowUpRight,
  Circle,
  Crosshair,
  Minus,
  MousePointer2,
  Magnet,
  RectangleHorizontal,
  RotateCcw,
  Trash2,
  TrendingUp,
} from "lucide-react";

type Tool = "select" | "trend" | "ray" | "horizontal" | "vertical" | "rectangle";
type Anchor = { time: number; price: number };
type Drawing = {
  id: string;
  type: Exclude<Tool, "select">;
  points: Anchor[];
  color: string;
  createdAt: string;
};
type Preview = { type: Exclude<Tool, "select">; points: Anchor[] };
type OverlayPoint = { x: number; y: number };
type EditState = {
  id: string;
  mode: "move" | "anchor";
  anchorIndex: number;
  start: Anchor;
  initial: Drawing;
};

const TOOL_OPTIONS: Array<{ id: Tool; label: string; title: string }> = [
  { id: "select", label: "เลือก", title: "เลือกและย้ายเส้น" },
  { id: "trend", label: "Trend", title: "วาดเส้นแนวโน้ม" },
  { id: "ray", label: "Ray", title: "วาดเส้นต่อแนวโน้มไปทางขวา" },
  { id: "horizontal", label: "แนวรับ/ต้าน", title: "วาดเส้นแนวนอนตามระดับราคา" },
  { id: "vertical", label: "แนวตั้ง", title: "ทำเครื่องหมายเวลา" },
  { id: "rectangle", label: "โซนราคา", title: "วาดกรอบโซนราคา" },
];

const DEFAULT_COLOR = "#47734f";

function chartTime(timestamp: string): number {
  return Math.floor(Date.parse(timestamp) / 1000);
}

function timeCoordinate(chart: any, time: number): number | null {
  const scale = chart?.timeScale?.();
  if (!scale) return null;
  const logical = scale.timeToIndex(time as any, false);
  if (logical === null || logical === undefined) return null;
  const coordinate = scale.logicalToCoordinate(logical);
  return typeof coordinate === "number" && Number.isFinite(coordinate) ? coordinate : null;
}

function validDrawing(value: unknown): value is Drawing {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<Drawing>;
  const supported = ["trend", "ray", "horizontal", "vertical", "rectangle"];
  if (
    typeof item.id !== "string" ||
    !supported.includes(String(item.type)) ||
    !Array.isArray(item.points) ||
    item.points.length < 1 ||
    item.points.length > 2 ||
    typeof item.color !== "string"
  ) return false;
  return item.points.every((point) =>
    !!point &&
    typeof point.time === "number" &&
    Number.isFinite(point.time) &&
    typeof point.price === "number" &&
    Number.isFinite(point.price) &&
    point.price > 0
  );
}

function drawingId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `drawing-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function iconForTool(tool: Tool) {
  switch (tool) {
    case "select": return <MousePointer2 size={15} />;
    case "trend": return <TrendingUp size={15} />;
    case "ray": return <ArrowUpRight size={15} />;
    case "horizontal": return <Minus size={15} />;
    case "vertical": return <Crosshair size={15} />;
    case "rectangle": return <RectangleHorizontal size={15} />;
  }
}

export default function LunaDrawingChart({
  bars,
  symbol,
  interval,
}: {
  bars: LunaHistoricalBar[];
  symbol: string;
  interval: string;
}) {
  const chartHostRef = useRef<HTMLDivElement | null>(null);
  const chartApiRef = useRef<any>(null);
  const candleSeriesRef = useRef<any>(null);
  const barsRef = useRef(bars);
  barsRef.current = bars;

  const [chartReady, setChartReady] = useState(false);
  const [chartError, setChartError] = useState("");
  const [activeTool, setActiveTool] = useState<Tool>("select");
  const [snapToOhlc, setSnapToOhlc] = useState(true);
  const [drawings, setDrawings] = useState<Drawing[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [serverReadyKey, setServerReadyKey] = useState("");
  const [saveStatus, setSaveStatus] = useState("กำลังโหลดเส้นจากบัญชี");
  const [dirtyVersion, setDirtyVersion] = useState(0);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewPoint, setPreviewPoint] = useState<Anchor | null>(null);
  const [overlaySize, setOverlaySize] = useState({ width: 0, height: 320 });
  const [renderTick, setRenderTick] = useState(0);
  const chartKeyRef = useRef("");
  const [notice, setNotice] = useState("เลือกเครื่องมือแล้วลากบนกราฟเพื่อวาดเส้น");

  const storageKey = `${symbol}:${interval}`;
  const annotationsReady = serverReadyKey === storageKey;
  const visibleDrawings = annotationsReady ? drawings : [];
  const refreshOverlay = useCallback(() => {
    const chart = chartApiRef.current;
    const host = chartHostRef.current;
    if (!chart || !host) return;
    const timeWidth = Number(chart.timeScale().width()) || Math.max(0, host.clientWidth - 64);
    setOverlaySize({ width: timeWidth, height: host.clientHeight || 320 });
    setRenderTick((value) => value + 1);
  }, []);

  // Lightweight Charts is browser-only. Load it after mount to keep Next.js SSR safe.
  useEffect(() => {
    let cancelled = false;
    let resizeObserver: ResizeObserver | null = null;
    let unsubscribeRange: (() => void) | null = null;

    async function mountChart() {
      const host = chartHostRef.current;
      if (!host) return;
      try {
        const lightweightCharts = await import("lightweight-charts");
        if (cancelled) return;
        const chart = lightweightCharts.createChart(host, {
          autoSize: true,
          height: 320,
          layout: {
            background: { type: lightweightCharts.ColorType.Solid, color: "#fffdf7" },
            textColor: "#566156",
            fontFamily: "Inter, ui-sans-serif, system-ui, sans-serif",
            attributionLogo: true,
          },
          grid: {
            vertLines: { color: "#f0eee7" },
            horzLines: { color: "#e9e6de" },
          },
          rightPriceScale: {
            borderColor: "#ded9cf",
            scaleMargins: { top: 0.1, bottom: 0.12 },
          },
          timeScale: {
            borderColor: "#ded9cf",
            timeVisible: true,
            secondsVisible: false,
            rightOffset: 4,
            barSpacing: 9,
            minBarSpacing: 3,
          },
          crosshair: { mode: lightweightCharts.CrosshairMode.Normal },
          handleScroll: {
            mouseWheel: true,
            pressedMouseMove: true,
            horzTouchDrag: true,
            vertTouchDrag: true,
          },
          handleScale: {
            mouseWheel: true,
            pinch: true,
            axisPressedMouseMove: true,
          },
          localization: {
            locale: "th-TH",
            timeFormatter: (time: any) => {
              const seconds = typeof time === "number" ? time : NaN;
              if (!Number.isFinite(seconds)) return String(time);
              return new Intl.DateTimeFormat("th-TH", {
                timeZone: "Asia/Bangkok",
                day: "2-digit",
                month: "short",
                hour: "2-digit",
                minute: "2-digit",
                hourCycle: "h23",
              }).format(new Date(seconds * 1000));
            },
          },
        });
        const series = chart.addSeries(lightweightCharts.CandlestickSeries, {
          upColor: "#527354",
          downColor: "#9a4942",
          borderUpColor: "#527354",
          borderDownColor: "#9a4942",
          wickUpColor: "#527354",
          wickDownColor: "#9a4942",
          priceLineVisible: true,
          lastValueVisible: true,
        });

        if (cancelled) {
          chart.remove();
          return;
        }

        chartApiRef.current = chart;
        candleSeriesRef.current = series;
        const data = barsRef.current
          .map((bar) => ({
            time: chartTime(bar.timestamp) as any,
            open: bar.open,
            high: bar.high,
            low: bar.low,
            close: bar.close,
          }))
          .filter((bar) =>
            Number.isFinite(bar.time) &&
            [bar.open, bar.high, bar.low, bar.close].every((value) => Number.isFinite(value) && value > 0)
          )
          .sort((a, b) => a.time - b.time);
        series.setData(data);
        if (data.length > 96) {
          chart.timeScale().setVisibleLogicalRange({ from: data.length - 96, to: data.length - 1 });
        } else {
          chart.timeScale().fitContent();
        }
        chartKeyRef.current = `${symbol}:${interval}`;

        const onRangeChange = () => refreshOverlay();
        chart.timeScale().subscribeVisibleLogicalRangeChange(onRangeChange);
        unsubscribeRange = () => chart.timeScale().unsubscribeVisibleLogicalRangeChange(onRangeChange);

        resizeObserver = new ResizeObserver(() => {
          refreshOverlay();
        });
        resizeObserver.observe(host);
        refreshOverlay();
        setChartReady(true);
      } catch (error) {
        if (!cancelled) {
          setChartError(error instanceof Error ? error.message : "ไม่สามารถเปิดกราฟได้");
        }
      }
    }

    void mountChart();
    return () => {
      cancelled = true;
      resizeObserver?.disconnect();
      unsubscribeRange?.();
      chartApiRef.current?.remove();
      chartApiRef.current = null;
      candleSeriesRef.current = null;
      chartKeyRef.current = "";
      setChartReady(false);
    };
  }, [refreshOverlay]);

  // Replace the chart series only when the selected market data changes.
  useEffect(() => {
    const series = candleSeriesRef.current;
    const chart = chartApiRef.current;
    if (!series || !chart) return;
    if (!bars.length) {
      series.setData([]);
      chartKeyRef.current = "";
      refreshOverlay();
      return;
    }
    const data = bars
      .map((bar) => ({
        time: chartTime(bar.timestamp) as any,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
      }))
      .filter((bar) =>
        Number.isFinite(bar.time) &&
        [bar.open, bar.high, bar.low, bar.close].every((value) => Number.isFinite(value) && value > 0)
      )
      .sort((a, b) => a.time - b.time);
    const nextChartKey = `${symbol}:${interval}`;
    const visibleRange = chart.timeScale().getVisibleLogicalRange();
    const wasFollowingLatest = !visibleRange || (data.length - 1 - visibleRange.to) <= 2;
    series.setData(data);
    if (chartKeyRef.current !== nextChartKey || wasFollowingLatest) {
      if (data.length > 96) {
        chart.timeScale().setVisibleLogicalRange({ from: data.length - 96, to: data.length - 1 });
      } else {
        chart.timeScale().fitContent();
      }
    }
    chartKeyRef.current = nextChartKey;
    refreshOverlay();
  }, [bars, symbol, interval, chartReady, refreshOverlay]);

  // Load drawings from the authenticated LUNA API. The server scopes every row to
  // the verified session user; no browser-local cache is used across accounts.
  useEffect(() => {
    const controller = new AbortController();
    setServerReadyKey("");
    setDrawings([]);
    setSelectedId(null);
    setPreview(null);
    setPreviewPoint(null);
    setDirtyVersion(0);
    setSaveStatus("กำลังโหลดเส้นจากบัญชี");

    const query = new URLSearchParams({ symbol, interval });
    fetch(`/api/luna/chart-annotations?${query.toString()}`, {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
      signal: controller.signal,
    }).then(async (response) => {
      const payload = await response.json();
      if (!response.ok || payload?.ok !== true) {
        throw new Error(payload?.error ?? "ไม่สามารถโหลดเส้นจากบัญชีได้");
      }
      const next = Array.isArray(payload.drawings) ? payload.drawings.filter(validDrawing) : [];
      setDrawings(next);
      setServerReadyKey(storageKey);
      setSaveStatus("โหลดเส้นจากบัญชีแล้ว");
    }).catch((error) => {
      if (controller.signal.aborted) return;
      setDrawings([]);
      setSaveStatus(error instanceof Error ? error.message : "โหลดเส้นจากบัญชีไม่สำเร็จ");
    });

    return () => controller.abort();
  }, [interval, storageKey, symbol]);

  // Persist the complete annotation set after a short debounce to avoid a request
  // for every pointer-move while a user is dragging an anchor.
  useEffect(() => {
    if (serverReadyKey !== storageKey || dirtyVersion === 0) return;
    const controller = new AbortController();
    const saveRevision = dirtyVersion;
    setSaveStatus("มีการเปลี่ยนแปลง · กำลังบันทึก");
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch("/api/luna/chart-annotations", {
          method: "PUT",
          credentials: "same-origin",
          cache: "no-store",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ symbol, interval, drawings }),
          signal: controller.signal,
        });
        const payload = await response.json();
        if (!response.ok || payload?.ok !== true) {
          throw new Error(payload?.error ?? "บันทึกเส้นไม่สำเร็จ");
        }
        if (!controller.signal.aborted && saveRevision === dirtyVersion) {
          setSaveStatus("บันทึกเส้นไว้ในบัญชีแล้ว");
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        setSaveStatus(error instanceof Error ? error.message : "บันทึกเส้นไม่สำเร็จ");
      }
    }, 450);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [dirtyVersion, drawings, interval, serverReadyKey, storageKey, symbol]);

  const pointFromClient = useCallback((clientX: number, clientY: number): Anchor | null => {
    const host = chartHostRef.current;
    const chart = chartApiRef.current;
    const series = candleSeriesRef.current;
    if (!host || !chart || !series) return null;
    const rect = host.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || y < 0 || x > overlaySize.width || y > rect.height) return null;
    const time = chart.timeScale().coordinateToTime(x);
    const price = series.coordinateToPrice(y);
    if (typeof time !== "number" || typeof price !== "number" || !Number.isFinite(price) || price <= 0) return null;

    if (snapToOhlc && barsRef.current.length) {
      let nearest = barsRef.current[0];
      let nearestTimeDistance = Math.abs(chartTime(nearest.timestamp) - time);
      for (const bar of barsRef.current.slice(1)) {
        const distance = Math.abs(chartTime(bar.timestamp) - time);
        if (distance < nearestTimeDistance) {
          nearest = bar;
          nearestTimeDistance = distance;
        }
      }
      const ohlc = [nearest.open, nearest.high, nearest.low, nearest.close];
      const snappedPrice = ohlc.reduce((best, candidate) =>
        Math.abs(candidate - price) < Math.abs(best - price) ? candidate : best
      );
      return { time: chartTime(nearest.timestamp), price: snappedPrice };
    }

    return { time, price };
  }, [overlaySize.width, snapToOhlc]);

  const coordinateFor = useCallback((point: Anchor): OverlayPoint | null => {
    const chart = chartApiRef.current;
    const series = candleSeriesRef.current;
    if (!chart || !series) return null;
    const x = timeCoordinate(chart, point.time);
    const y = series.priceToCoordinate(point.price);
    if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x, y };
  }, []);

  const markDirty = useCallback(() => setDirtyVersion((value) => value + 1), []);

  const addDrawing = useCallback((type: Exclude<Tool, "select">, points: Anchor[]) => {
    const drawing: Drawing = {
      id: drawingId(),
      type,
      points,
      color: DEFAULT_COLOR,
      createdAt: new Date().toISOString(),
    };
    setDrawings((current) => [...current, drawing]);
    markDirty();
    setSelectedId(drawing.id);
    setPreview(null);
    setPreviewPoint(null);
    setNotice("เพิ่มเส้นแล้ว · กำลังบันทึกลงบัญชี");
  }, [markDirty]);

  const pointerDragRef = useRef<{
    startClientX: number;
    startClientY: number;
    start: Anchor;
    current: Anchor;
    pointerId: number;
  } | null>(null);
  const pendingAnchorRef = useRef<Anchor | null>(null);
  const editRef = useRef<EditState | null>(null);

  const updateEditedDrawing = useCallback((state: EditState, current: Anchor) => {
    const timeDelta = current.time - state.start.time;
    const priceDelta = current.price - state.start.price;
    markDirty();
    setDrawings((items) => items.map((drawing) => {
      if (drawing.id !== state.id) return drawing;
      if (state.mode === "anchor") {
        const points = drawing.points.map((point, index) => {
          if (index !== state.anchorIndex) return point;
          if (drawing.type === "horizontal") return { ...point, price: current.price };
          if (drawing.type === "vertical") return { ...point, time: current.time };
          return current;
        });
        return { ...drawing, points };
      }
      const points = state.initial.points.map((point) => {
        if (drawing.type === "horizontal") return { ...point, price: point.price + priceDelta };
        if (drawing.type === "vertical") return { ...point, time: point.time + timeDelta };
        return { time: point.time + timeDelta, price: point.price + priceDelta };
      });
      return { ...drawing, points };
    }));
  }, [markDirty]);

  const handlePointerDown = useCallback((event: ReactPointerEvent<SVGSVGElement>) => {
    if (activeTool === "select") {
      const target = event.target as Element;
      const drawingIdValue = target.getAttribute("data-drawing-id")
        ?? target.closest("[data-drawing-id]")?.getAttribute("data-drawing-id")
        ?? undefined;
      const anchorIndex = target.getAttribute("data-anchor-index") ?? undefined;
      if (!drawingIdValue) {
        setSelectedId(null);
        return;
      }
      const drawing = drawings.find((item) => item.id === drawingIdValue);
      if (!drawing) return;
      setSelectedId(drawing.id);
      const point = pointFromClient(event.clientX, event.clientY);
      if (!point) return;
      editRef.current = {
        id: drawing.id,
        mode: anchorIndex === undefined ? "move" : "anchor",
        anchorIndex: anchorIndex === undefined ? -1 : Number(anchorIndex),
        start: point,
        initial: drawing,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
      return;
    }

    const point = pointFromClient(event.clientX, event.clientY);
    if (!point) return;
    pointerDragRef.current = {
      startClientX: event.clientX,
      startClientY: event.clientY,
      start: point,
      current: point,
      pointerId: event.pointerId,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  }, [activeTool, drawings, pointFromClient]);

  const handlePointerMove = useCallback((event: ReactPointerEvent<SVGSVGElement>) => {
    const point = pointFromClient(event.clientX, event.clientY);
    if (editRef.current && point) {
      updateEditedDrawing(editRef.current, point);
      setRenderTick((value) => value + 1);
      return;
    }

    if (pointerDragRef.current && point) {
      pointerDragRef.current.current = point;
      const tool = activeTool as Exclude<Tool, "select">;
      setPreview({ type: tool, points: [pointerDragRef.current.start, point] });
      setPreviewPoint(point);
    } else if (point && activeTool !== "select" && pendingAnchorRef.current) {
      const tool = activeTool as Exclude<Tool, "select">;
      setPreview({ type: tool, points: [pendingAnchorRef.current, point] });
      setPreviewPoint(point);
    } else {
      refreshOverlay();
    }
  }, [activeTool, pointFromClient, refreshOverlay, updateEditedDrawing]);

  const handlePointerUp = useCallback((event: ReactPointerEvent<SVGSVGElement>) => {
    if (editRef.current) {
      editRef.current = null;
      return;
    }
    const drag = pointerDragRef.current;
    if (!drag) return;
    const point = pointFromClient(event.clientX, event.clientY) ?? drag.current;
    const distance = Math.hypot(event.clientX - drag.startClientX, event.clientY - drag.startClientY);
    const tool = activeTool as Exclude<Tool, "select">;
    pointerDragRef.current = null;

    if (tool === "horizontal" || tool === "vertical") {
      addDrawing(tool, [drag.start]);
      pendingAnchorRef.current = null;
      setPreview(null);
      return;
    }

    if (distance >= 5) {
      addDrawing(tool, [drag.start, point]);
      pendingAnchorRef.current = null;
      return;
    }

    if (!pendingAnchorRef.current) {
      pendingAnchorRef.current = drag.start;
      setPreview({ type: tool, points: [drag.start] });
      setNotice("เลือกจุดที่สองเพื่อจบการวาด หรือกด Esc เพื่อยกเลิก");
    } else {
      addDrawing(tool, [pendingAnchorRef.current, drag.start]);
      pendingAnchorRef.current = null;
    }
  }, [activeTool, addDrawing, pointFromClient]);

  const cancelDraft = useCallback(() => {
    pointerDragRef.current = null;
    editRef.current = null;
    pendingAnchorRef.current = null;
    setPreview(null);
    setPreviewPoint(null);
    setNotice("ยกเลิกการวาดแล้ว");
  }, []);

  const deleteSelected = useCallback(() => {
    if (!selectedId) return;
    setDrawings((items) => items.filter((drawing) => drawing.id !== selectedId));
    markDirty();
    setSelectedId(null);
    setNotice("ลบเส้นที่เลือกแล้ว");
  }, [markDirty, selectedId]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") cancelDraft();
      if ((event.key === "Delete" || event.key === "Backspace") && selectedId) {
        const target = event.target as HTMLElement | null;
        if (target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
        deleteSelected();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cancelDraft, deleteSelected, selectedId]);

  const renderedItems = useMemo(() => {
    const renderOne = (drawing: Drawing, isPreview = false) => {
      const points = drawing.points.map(coordinateFor);
      const color = drawing.color;
      const selected = drawing.id === selectedId && !isPreview;
      const common = {
        stroke: color,
        strokeWidth: selected ? 2.8 : 2,
        fill: "none",
        vectorEffect: "non-scaling-stroke" as const,
        strokeLinecap: "round" as const,
      };
      if (drawing.type === "horizontal") {
        if (!drawing.points[0]) return null;
        const y = candleSeriesRef.current?.priceToCoordinate(drawing.points[0].price);
        if (y === null || y === undefined) return null;
        return <g key={drawing.id} data-drawing-id={drawing.id}>
          {!isPreview && <line x1={0} y1={y} x2={overlaySize.width} y2={y} stroke="transparent" strokeWidth={16} pointerEvents="stroke" data-drawing-id={drawing.id} />}
          <line x1={0} y1={y} x2={overlaySize.width} y2={y} {...common} pointerEvents="none" />
          <text x={Math.max(8, overlaySize.width - 8)} y={y - 6} textAnchor="end" fill={color} fontSize="11" fontWeight="700" pointerEvents="none">{drawing.points[0].price.toFixed(2)}</text>
          {selected && <>
            <circle cx={overlaySize.width / 2} cy={y} r={13} fill="transparent" pointerEvents="all" data-drawing-id={drawing.id} data-anchor-index="0" />
            <circle cx={overlaySize.width / 2} cy={y} r={5} fill="#fff" stroke={color} strokeWidth={2} pointerEvents="none" />
          </>}
        </g>;
      }
      if (drawing.type === "vertical") {
        const x = drawing.points[0] ? timeCoordinate(chartApiRef.current, drawing.points[0].time) : null;
        if (x === null || x === undefined) return null;
        return <g key={drawing.id} data-drawing-id={drawing.id}>
          {!isPreview && <line x1={x} y1={0} x2={x} y2={overlaySize.height} stroke="transparent" strokeWidth={16} pointerEvents="stroke" data-drawing-id={drawing.id} />}
          <line x1={x} y1={0} x2={x} y2={overlaySize.height} {...common} strokeDasharray="5 4" pointerEvents="none" />
          {selected && <>
            <circle cx={x} cy={overlaySize.height / 2} r={13} fill="transparent" pointerEvents="all" data-drawing-id={drawing.id} data-anchor-index="0" />
            <circle cx={x} cy={overlaySize.height / 2} r={5} fill="#fff" stroke={color} strokeWidth={2} pointerEvents="none" />
          </>}
        </g>;
      }
      const a = points[0];
      const b = points[1] ?? (previewPoint ? coordinateFor(previewPoint) : null);
      if (!a || !b) return null;
      if (drawing.type === "rectangle") {
        const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
        const width = Math.abs(b.x - a.x), height = Math.abs(b.y - a.y);
        return <g key={drawing.id} data-drawing-id={drawing.id}>
          {!isPreview && <rect x={x} y={y} width={width} height={height} fill="transparent" stroke="transparent" strokeWidth={12} pointerEvents="all" data-drawing-id={drawing.id} />}
          <rect x={x} y={y} width={width} height={height} fill={color} fillOpacity={0.08} stroke={color} strokeWidth={selected ? 2.8 : 2} strokeDasharray={isPreview ? "5 4" : undefined} pointerEvents="none" />
          {selected && drawing.points.map((point, index) => {
            const xy = coordinateFor(point);
            return xy ? <g key={index}>
              <circle cx={xy.x} cy={xy.y} r={13} fill="transparent" pointerEvents="all" data-drawing-id={drawing.id} data-anchor-index={index} />
              <circle cx={xy.x} cy={xy.y} r={5} fill="#fff" stroke={color} strokeWidth={2} pointerEvents="none" />
            </g> : null;
          })}
        </g>;
      }
      const endX = drawing.type === "ray" ? overlaySize.width : b.x;
      let endY = b.y;
      if (drawing.type === "ray" && Math.abs(b.x - a.x) > 0.001) {
        endY = a.y + ((b.y - a.y) / (b.x - a.x)) * (endX - a.x);
      }
      return <g key={drawing.id} data-drawing-id={drawing.id}>
        {!isPreview && <line x1={a.x} y1={a.y} x2={endX} y2={endY} stroke="transparent" strokeWidth={16} pointerEvents="stroke" data-drawing-id={drawing.id} />}
        <line x1={a.x} y1={a.y} x2={endX} y2={endY} {...common} strokeDasharray={isPreview ? "5 4" : undefined} pointerEvents="none" />
        {selected && drawing.points.map((point, index) => {
          const xy = coordinateFor(point);
          return xy ? <g key={index}>
            <circle cx={xy.x} cy={xy.y} r={13} fill="transparent" pointerEvents="all" data-drawing-id={drawing.id} data-anchor-index={index} />
            <circle cx={xy.x} cy={xy.y} r={5} fill="#fff" stroke={color} strokeWidth={2} pointerEvents="none" />
          </g> : null;
        })}
      </g>;
    };
    void renderTick;
    const saved = visibleDrawings.map((drawing) => renderOne(drawing)).filter(Boolean);
    if (!preview) return saved;
    const draft: Drawing = {
      id: "draft-preview",
      type: preview.type,
      points: preview.points.length === 1 && previewPoint ? [preview.points[0], previewPoint] : preview.points,
      color: DEFAULT_COLOR,
      createdAt: "",
    };
    return [...saved, renderOne(draft, true)];
  }, [coordinateFor, visibleDrawings, overlaySize.height, overlaySize.width, preview, previewPoint, renderTick, selectedId]);

  return (
    <div className="luna-drawing-chart">
      <div className="luna-drawing-toolbar" role="toolbar" aria-label="เครื่องมือวาดบนกราฟ">
        <div className="luna-drawing-tool-group">
          {TOOL_OPTIONS.map((tool) => (
            <button
              key={tool.id}
              type="button"
              className={activeTool === tool.id ? "active" : ""}
              title={tool.title}
              aria-pressed={activeTool === tool.id}
              disabled={!annotationsReady}
              onClick={() => {
                cancelDraft();
                setActiveTool(tool.id);
                setNotice(tool.id === "select" ? "เลือกเส้นเพื่อย้ายจุดหรือเลื่อนทั้งเส้น" : tool.title + " · คลิกสองจุดหรือกดลาก");
              }}
            >
              {iconForTool(tool.id)}
              <span>{tool.label}</span>
            </button>
          ))}
        </div>
        <div className="luna-drawing-actions">
          <button
            type="button"
            className={snapToOhlc ? "active" : ""}
            aria-pressed={snapToOhlc}
            onClick={() => {
              setSnapToOhlc((enabled) => !enabled);
              setNotice(snapToOhlc ? "ปิด Snap to OHLC แล้ว" : "เปิด Snap to OHLC แล้ว · จุดใหม่จะยึดกับ O/H/L/C ของแท่งใกล้ที่สุด");
            }}
            title="ดูดจุดวาดไปยัง Open / High / Low / Close ของแท่งเทียนที่ใกล้ที่สุด"
          >
            <Magnet size={15} /><span>Snap OHLC {snapToOhlc ? "ON" : "OFF"}</span>
          </button>
          <button type="button" onClick={deleteSelected} disabled={!annotationsReady || !selectedId} title="ลบเส้นที่เลือก">
            <Trash2 size={15} /><span>ลบ</span>
          </button>
          <button type="button" onClick={() => {
            if (!visibleDrawings.length) return;
            setDrawings([]);
            markDirty();
            setSelectedId(null);
            setNotice("ลบเส้นทั้งหมดของหุ้นและ Timeframe นี้แล้ว");
          }} disabled={!annotationsReady || !visibleDrawings.length} title="ลบเส้นทั้งหมดของกราฟนี้">
            <RotateCcw size={15} /><span>ล้างทั้งหมด</span>
          </button>
        </div>
      </div>

      <div className="luna-drawing-instruction">
        <span>{activeTool === "select" ? <MousePointer2 size={13} /> : <Circle size={10} />}</span>
        <span>{annotationsReady ? notice : saveStatus}</span>
        <strong>{visibleDrawings.length} เส้น</strong>
      </div>

      <div
        className="luna-lwc-stage"
        onPointerDown={(event) => {
          if (activeTool === "select" && (event.target as Element).closest(".luna-lwc-host")) {
            setSelectedId(null);
          }
        }}
        onPointerMove={(event) => {
          // A price-axis drag changes the y/price mapping without changing the
          // horizontal logical range. Refresh only in the axis gutter, not on
          // every mouse move across the candle plot.
          const host = chartHostRef.current;
          if (!host) return;
          const rect = host.getBoundingClientRect();
          if (event.clientX - rect.left >= overlaySize.width) refreshOverlay();
        }}
        onPointerUp={() => refreshOverlay()}
        onWheel={() => refreshOverlay()}
      >
        <div ref={chartHostRef} className="luna-lwc-host" />
        {chartReady && overlaySize.width > 0 && (
          <svg
            className={"luna-drawing-overlay " + (activeTool === "select" ? "select-mode" : "draw-mode")}
            style={{ width: overlaySize.width, height: overlaySize.height, pointerEvents: annotationsReady ? undefined : "none" }}
            viewBox={`0 0 ${overlaySize.width} ${overlaySize.height}`}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={cancelDraft}
            role="presentation"
          >
            {renderedItems}
          </svg>
        )}
        {chartError && <div className="luna-chart-error">ไม่สามารถแสดงกราฟ: {chartError}</div>}
        {!chartReady && !chartError && <div className="luna-chart-loading">กำลังเตรียมกราฟราคา…</div>}
      </div>

      <div className="luna-drawing-foot">
        <span>แท่งเทียน {bars.length} แท่ง · {interval} · ราคาอ้างอิงจากข้อมูล OHLC ที่ตรวจสอบแหล่งที่มาแล้ว</span>
        <span>{saveStatus} · บัญชีผู้ใช้ / {symbol} / {interval}</span>
        <a href="https://www.tradingview.com/" target="_blank" rel="noreferrer">Charting by TradingView</a>
      </div>
    </div>
  );
}

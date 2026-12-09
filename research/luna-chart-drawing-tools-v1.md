# LUNA Chart Drawing Tools — Research & Implementation Blueprint v1

**Status:** Interactive prototype + authenticated server persistence committed on a dedicated research branch; not merged or deployed  
**Branch:** `research/chart-drawing-tools-v1-20261209`  
**Scope:** Chart rendering and user annotations only. No trading or portfolio changes.

## Executive decision

For LUNA, use **TradingView Lightweight Charts (Apache 2.0) + a dedicated drawing/annotation layer built with its series primitives**.

Do not replace the SETTRADE market-data gateway, do not embed the hosted TradingView widget, and do not connect drawings to order execution. The existing OHLC validation and `settrade-open-api-historical` source check remain authoritative.

TradingView Advanced Charts has a much richer built-in drawing API (including multi-point trend lines, rays, channels and Fibonacci tools), but TradingView states that Advanced Charts / Trading Platform are not provided for personal projects, hobbies, studies or testing; their licenses are for companies using public web projects/apps. LUNA's current private/internal paper-trading use is not a safe assumption for that licence, so do not base this implementation on it without written permission.

## Findings from LUNA source

Inspected on the Financial Profile research branch:

- `app/luna/market-history-panel.tsx` contains a hand-built SVG candlestick renderer (`CandlestickChart`).
- The chart is static: it draws candle bodies/wicks and grid labels, but has no drawing toolbar, pointer-driven line placement, annotation selection/editing, zoom/pan integration, or saved drawing state.
- The UI requests 96 candles and renders only the latest 72.
- It validates timestamp and OHLC relationships before rendering.
- Data is accepted only when the gateway returns `source === "settrade-open-api-historical"`, with matching symbol and interval.
- `app/api/luna/market-bars/route.ts` validates and normalizes OHLC data and currently allows a maximum request limit of 500.
- `package.json` does not currently include a charting library.

The existing data pipeline can therefore be preserved while the renderer is replaced.

## Technology comparison

| Option | Drawing capability | Licence / cost fit | LUNA decision |
|---|---|---|---|
| TradingView Lightweight Charts | Interactive financial charts; drawing tools can be added through series primitives/custom plugins | Apache 2.0, open source | **Recommended** |
| TradingView Advanced Charts | Mature drawing API; built-in multi-point shapes such as trend lines and Fibonacci tools | Proprietary; not offered for personal projects, hobbies, studies or testing | Do not select for current private LUNA use without written licence confirmation |
| Highcharts Stock + Stock Tools | Stock Tools GUI for annotations, indicators and zoom; draggable annotations | Commercial product; confirm applicable licence and cost | Not selected because the project prioritizes zero recurring cost |
| Hand-built SVG overlay on current chart | Can draw simple lines | No additional library cost, but LUNA would need to implement scales, hit-testing, selection, drag, zoom/pan and persistence itself | Suitable only for a short proof of concept, not the durable chart foundation |

### Why Lightweight Charts

1. It is Apache 2.0 and intended for interactive financial charts.
2. Its plugin API supports custom drawing tools and annotations through series primitives.
3. Official TradingView examples include trend-line, rectangle-drawing and vertical-line examples.
4. Its time/price coordinate model is a better foundation for preserving drawings when the user zooms, scrolls or resizes the chart.
5. It can continue to display LUNA's own SETTRADE OHLC data; selecting the library does not require using TradingView's market data.

Important qualification: Lightweight Charts does not give LUNA the full Advanced Charts drawing toolbar automatically. The drawing interactions and save/load workflow still need to be implemented. TradingView labels its plugin examples as proof-of-concept starting points that are not fully production-optimized, so they should be reviewed and hardened rather than copied blindly.

## Proposed user experience

Initial toolbar:

- Cursor / inspect
- Trend line — two anchors
- Horizontal line — one price anchor; support/resistance
- Ray / extended line — two anchors
- Vertical line — one time anchor; event marker
- Rectangle — two opposite corners; price zone
- Delete / undo / redo
- Show/hide drawings and clear current symbol's drawings

Interaction:

1. Select a drawing tool; the cursor changes and LUNA shows a short instruction.
2. Place the required anchor point(s) on the chart. Support both click-click placement and press-drag placement.
3. Show a live preview before the final point is committed.
4. Allow selecting a drawing, moving it, adjusting its anchors, changing colour/width/style, hiding it, or deleting it.
5. In normal cursor mode, drawing input is disabled so chart pan/zoom and crosshair behavior remain natural.
6. Support mouse, touch and pen input; on mobile use large enough anchor hit targets.

First release should focus on four reliable primitives: trend line, horizontal line, vertical line and rectangle. Add Fibonacci, channels, pitchforks and measurement tools only after the base interaction/persistence passes tests.

## Data model and rendering rules

**Never save screen-pixel coordinates as the drawing's source of truth.**

Store anchors in chart coordinates:
- `time`: normalized UTC timestamp / chart time value corresponding to an actual candle or date
- `price`: numeric price value in the instrument's price basis
- For a trend line or rectangle: two or more anchors as required by the shape
- For a horizontal line: one price anchor
- For a vertical line: one time anchor

The renderer converts saved time/price anchors to canvas coordinates using the chart's time and price scales on every draw. This keeps a drawing attached to the same candle/date and price as the chart zooms, scrolls, resizes or changes the visible range.

Persist manual drawings in a **new, isolated table**, for example `luna_chart_annotations`, with:
- user_id
- symbol
- exchange
- interval (or an explicit all-timeframes visibility setting)
- drawing_type
- points JSONB (time/price anchors)
- style JSONB (colour, width, dash, label)
- visibility / deleted state
- created_at / updated_at

Apply row-level security so a user can only read and modify their own manual drawings. Do not store annotations in Orders, Fills, Ledger, Portfolio, Raw Prices or the active strategy tables. A local-only prototype may temporarily use browser storage, but production drawings should be persisted server-side if they must survive sessions/devices.

## Connection to Financial Profile

Financial Profile should be presented in a distinct visual layer from price drawings:

- Price-anchored support/resistance and manual trend lines belong on the main candlestick pane.
- A 0–100 Financial Profile score belongs in a separate lower indicator pane because it is not expressed in baht and should not distort the stock's price axis.
- Individual Quality, Safety, Value and Growth sub-scores can be toggled in that lower pane.
- Financial statement release / disclosure events can be marked on the price timeline, but only at their conservative PIT availability time—not at period_end or an assumed publication date.
- Profile overlays must retain the existing PIT coverage and availability gates. No unverified financial data may be drawn as if it were a validated historical fact.

Manual drawings are user analysis aids only; they must not silently become entry/exit signals.

## Prototype implementation status (2026-12-09)

Committed on `research/chart-drawing-tools-v1-20261209`:

- Added and pinned `lightweight-charts@5.3.0`; chart code loads dynamically in the browser to avoid server-side rendering of the browser-only library.
- Replaced the static SVG candles in `app/luna/market-history-panel.tsx` with the interactive candlestick chart component while retaining the existing validated SETTRADE historical-bar API.
- Added toolbar tools for select/move, trend line, ray, horizontal support/resistance, vertical time marker and rectangle price zone. Optional Snap to OHLC magnet mode anchors new/edit points to the nearest candle's actual Open, High, Low or Close; it can be toggled off.
- Drawings are anchored to time and price. The renderer maps time through `timeToIndex` + `logicalToCoordinate` and price through the series price-scale APIs, rather than storing screen pixels. The user can select and drag a drawing or its anchors; Delete removes the selected drawing, and Clear All removes drawings for the current symbol/timeframe. Transparent hit-strokes and enlarged anchor targets improve pointer/touch selection.
- The panel requests up to 500 source-verified bars from the existing bounded API. The chart opens on the latest 96 by default; users can zoom/scroll back through the loaded window. On automatic refresh, the chart follows the latest bar only if the user was already near the right edge, otherwise it preserves the user's historical viewport.
- Drawings are persisted through `/api/luna/chart-annotations`, with `getLunaUser()` session verification on every request. API reads/writes are filtered by the verified `user_id`, symbol and interval; the service-role key remains server-only.
- Added `public.luna_chart_annotation_sets` as a dedicated one-row-per-user/symbol/interval JSONB store. It has an FK to `auth.users(id)`, a 300-drawing cap, 256 KiB storage guard, RLS enabled, no `anon` / `authenticated` table privileges, and an explicit service-role-only policy. SQL verification confirmed public client roles cannot SELECT while `service_role` has required CRUD privileges.
- The annotation API validates symbol/timeframe, payload size, drawing types, unique IDs, anchor counts, finite time/price values and colour format before persistence. Client saves are debounced to prevent a request per pointer-move. Browser `localStorage` is no longer used, avoiding drawing leakage between different signed-in accounts on a shared browser.
- Database migrations are recorded as `20261209012711_luna_chart_annotation_sets_v1_20261209`, `20261209012742_luna_chart_annotation_service_role_policy_v1_20261209`, `20261209013022_luna_chart_annotation_authenticated_owner_rls_v1_20261209` and `20261209013238_luna_chart_annotation_restore_service_role_only_v1_20261209`. All four applied migration source files are committed under `supabase/migrations/`; the last is the explicit compensation restoring server-only access.
- A short-lived authenticated-role grant/policy experiment was applied while validating the access model, then rolled back after reviewing the pre-existing server-only security contract. The compensating migrations are tracked as `20261209013022_luna_chart_annotation_authenticated_owner_rls_v1_20261209` and `20261209013238_luna_chart_annotation_restore_service_role_only_v1_20261209`. The final verified live state is: zero annotation rows; only the explicit `service_role` policy remains; `anon` and `authenticated` have no table privileges; the API verifies the user's session and derives the row owner from that verified user ID before each service-role operation.
- This preserved existing design deliberately: the annotation table is not exposed directly to browser roles, and all CRUD is performed through the authenticated server API.
- Added the TradingView attribution notice and the chart logo/link.
- Added focused architecture tests for the new annotation table, API ownership checks, payload validation and source-verified market bars. GitHub Actions now runs those tests plus a focused TypeScript check covering the chart and route. The first repo-wide TypeScript check found two chart diagnostics (string literal for ColorType and a redundant narrowed condition); both were corrected. That run also surfaced pre-existing unrelated errors in `app/luna/unified/page.tsx`, `luna-th1h/src/*.test.ts` and `tests/browser/luna-compat.spec.ts`. The focused workflow now also targets the PR's actual base branch (`research/financial-profile-v1-20261208`), as well as `master`. Focused CI **passed twice**: [GitHub Actions run #48206185675](https://github.com/sakdiphongkan-ops/ceos-platform/actions/runs/48206185675) on the base drawing prototype and [run #48206486437](https://github.com/sakdiphongkan-ops/ceos-platform/actions/runs/48206486437) after adding optional Snap to OHLC. Both `node --test tests/luna2/chart-annotations.test.mjs` and `npx tsc --noEmit -p tsconfig.chart-drawing.json` completed successfully in the latest run.
- This branch does not change production/main code, trading signals, orders, fills, ledger, portfolio or paper/live execution controls.

This is a review prototype only. It has not been deployed to the live LUNA application. Confirm TypeScript CI and run desktop + Android interaction checks before considering a merge.

## Implementation sequence

1. **Renderer migration:** create a client-only Lightweight Charts component; convert validated OHLC bars to the v5 candlestick series format; preserve symbol, interval, source, fetched-at and stale-data indicators.
2. **Chart navigation:** initial resize handling, crosshair, scroll/zoom, 500-bar bounded history and viewport preservation are implemented. Still verify the actual SETTRADE gateway returns the requested history depth for each timeframe before promising longer lookbacks.
3. **Drawing primitives:** first release implements trend, ray, horizontal, vertical and rectangle tools with time/price anchors. Optional OHLC magnet snapping is implemented; Fibonacci/channel tools remain future work.
4. **Editing UX:** selection, endpoint/body dragging, delete, clear-all, escape/cancel and enlarged touch hit targets are implemented. Undo/redo and user-configurable styles remain future work.
5. **Persistence:** implemented with a separate table and service-role-only RLS behind a session-verified API; saved sets are scoped by user + symbol + interval.
6. **Indicator pane:** add Financial Profile score/subscores separately from the price scale only when the historical PIT score series is available.
7. **Validation and release:** test on desktop and Android/mobile widths; release behind a feature flag; preserve a rollback path to the existing SVG chart.

## Acceptance criteria

- A user can draw a trend line between two candle/time-price points and a horizontal support/resistance line at an exact price.
- Lines remain attached to their original time and price after zoom, pan, resize, refresh and reload.
- Switching symbol loads only that symbol's drawings; switching interval follows the configured visibility behavior.
- Drawings can be selected, moved, restyled, undone and deleted; touch hit targets work on Android.
- No unverified/missing OHLC bar is fabricated to fill gaps.
- No drawing operation changes a signal, backtest result, paper order, fill, ledger, cash balance or portfolio.
- Financial Profile's numeric score never shares the baht price axis.
- Tests cover time-zone conversion (Asia/Bangkok display, UTC storage), duplicate timestamps, empty bars, stale feeds, RLS cross-user isolation and malformed drawing JSON.

## Risks / open checks

- The history endpoint is bounded at 500 bars and the panel requests 500. The chart initially displays the latest 96, with horizontal scroll/zoom through the loaded window. On refresh it follows the latest bar only if the user was already near the right edge; otherwise it preserves the historical viewport.
- Intraday timestamps need a single, consistent UTC representation while labels display Asia/Bangkok. Never persist local formatted date strings as the anchor.
- SET price adjustments, corporate actions and symbol changes can affect whether a historical anchor matches an adjusted or unadjusted series. The drawing metadata should record the price basis/version used.
- The current SETTRADE history gateway's actual depth and interval support must be verified before promising long lookbacks.
- The annotation table and service-role-only policy are already applied in the connected LUNA Supabase project and tracked in migrations. The table has no direct `anon` / `authenticated` privileges, and no trading tables or execution controls were modified.
- Third-party packages advertising large collections of TradingView-like drawing tools exist, but require independent maintenance, licence, security, API stability and mobile-interaction audits before adoption. The preferred baseline is LUNA-owned primitives based on the official Lightweight Charts API/examples.

## Primary technical references

- Lightweight Charts licence and library comparison: https://www.tradingview.com/free-charting-libraries/
- Lightweight Charts plugins overview: https://tradingview.github.io/lightweight-charts/docs/plugins/intro
- Lightweight Charts series primitives: https://tradingview.github.io/lightweight-charts/docs/plugins/series-primitives
- Official plugin examples and production-readiness disclaimer: https://github.com/tradingview/lightweight-charts/tree/master/plugin-examples
- Lightweight Charts v5 plugin authoring reference: https://github.com/tradingview/lightweight-charts/blob/master/.github/skills/lightweight-charts-plugin-authoring/SKILL.md
- Advanced Charts Drawings API: https://www.tradingview.com/charting-library-docs/latest/ui_elements/drawings/drawings-api/
- Highcharts Annotations: https://www.highcharts.com/docs/advanced-chart-features/annotations-module
- Highcharts Stock Tools: https://www.highcharts.com/docs/stock/stock-tools

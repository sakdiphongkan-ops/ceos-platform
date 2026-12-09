import { test, expect } from "@playwright/test";

function verifiedBars(count = 120) {
  const start = Date.UTC(2026, 11, 8, 3, 0, 0);
  return Array.from({ length: count }, (_, index) => {
    const open = 10 + index * 0.01;
    const close = open + 0.03;
    return {
      timestamp: new Date(start + index * 15 * 60_000).toISOString(),
      open,
      high: close + 0.03,
      low: open - 0.02,
      close,
      volume: 100_000 + index * 100,
    };
  });
}

test.describe("LUNA interactive chart drawing", () => {
  test("draws a trend line, saves time/price anchors, and restores it after reload", async ({ page }) => {
    let savedDrawings: Array<Record<string, unknown>> = [];
    const writes: Array<Record<string, unknown>> = [];

    await page.route("**/api/luna/market-bars**", async (route) => {
      const url = new URL(route.request().url());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          source: "settrade-open-api-historical",
          symbol: url.searchParams.get("symbol") ?? "PTT",
          interval: url.searchParams.get("interval") ?? "15m",
          fetched_at: "2026-12-09T04:35:00.000Z",
          bars: verifiedBars(),
        }),
      });
    });

    await page.route("**/api/luna/chart-annotations**", async (route) => {
      if (route.request().method() === "GET") {
        const url = new URL(route.request().url());
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            symbol: url.searchParams.get("symbol") ?? "PTT",
            interval: url.searchParams.get("interval") ?? "15m",
            drawings: savedDrawings,
            updated_at: null,
          }),
        });
        return;
      }

      if (route.request().method() === "PUT") {
        const payload = route.request().postDataJSON() as Record<string, unknown>;
        writes.push(payload);
        savedDrawings = Array.isArray(payload.drawings) ? payload.drawings as Array<Record<string, unknown>> : [];
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            symbol: payload.symbol,
            interval: payload.interval,
            drawings: savedDrawings,
            updated_at: "2026-12-09T04:36:00.000Z",
          }),
        });
        return;
      }

      await route.fulfill({ status: 405, contentType: "application/json", body: JSON.stringify({ ok: false }) });
    });

    await page.route("**/functions/v1/luna-api**", async (route) => {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ ok: false, error: "TEST_FIXTURE_UNAVAILABLE" }),
      });
    });

    await page.goto("/luna", { waitUntil: "domcontentloaded" });

    const toolbar = page.getByRole("toolbar", { name: "เครื่องมือวาดบนกราฟ" });
    await expect(toolbar).toBeVisible();
    const trendTool = toolbar.locator('button[title="วาดเส้นแนวโน้ม"]');
    await expect(trendTool).toBeEnabled();

    const overlay = page.locator("svg.luna-drawing-overlay");
    await expect(overlay).toBeVisible();
    const bounds = await overlay.boundingBox();
    expect(bounds).not.toBeNull();
    if (!bounds) throw new Error("Chart drawing overlay has no measurable bounds");

    await trendTool.click();
    await overlay.click({ position: { x: bounds.width * 0.24, y: bounds.height * 0.28 } });
    await overlay.click({ position: { x: bounds.width * 0.76, y: bounds.height * 0.68 } });

    await expect(page.locator(".luna-drawing-instruction strong")).toContainText("1 เส้น");
    await expect.poll(() => writes.length).toBeGreaterThan(0);
    expect(savedDrawings).toHaveLength(1);

    const drawing = savedDrawings[0];
    expect(drawing.type).toBe("trend");
    expect(Array.isArray(drawing.points)).toBeTruthy();
    expect((drawing.points as unknown[]).length).toBe(2);
    for (const point of drawing.points as Array<Record<string, unknown>>) {
      expect(typeof point.time).toBe("number");
      expect(typeof point.price).toBe("number");
      expect(Number(point.time)).toBeGreaterThan(0);
      expect(Number(point.price)).toBeGreaterThan(0);
    }

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("toolbar", { name: "เครื่องมือวาดบนกราฟ" })).toBeVisible();
    await expect(page.locator(".luna-drawing-instruction strong")).toContainText("1 เส้น");
    await expect(page.locator("svg.luna-drawing-overlay > g[data-drawing-id]")).toHaveCount(1);
  });

  test("drawing controls remain available at a mobile viewport", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });

    await page.route("**/api/luna/market-bars**", async (route) => {
      const url = new URL(route.request().url());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          source: "settrade-open-api-historical",
          symbol: url.searchParams.get("symbol") ?? "PTT",
          interval: url.searchParams.get("interval") ?? "15m",
          fetched_at: "2026-12-09T04:35:00.000Z",
          bars: verifiedBars(),
        }),
      });
    });

    await page.route("**/api/luna/chart-annotations**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, symbol: "PTT", interval: "15m", drawings: [], updated_at: null }),
      });
    });

    await page.route("**/functions/v1/luna-api**", async (route) => {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ ok: false, error: "TEST_FIXTURE_UNAVAILABLE" }),
      });
    });

    await page.goto("/luna", { waitUntil: "domcontentloaded" });
    const toolbar = page.getByRole("toolbar", { name: "เครื่องมือวาดบนกราฟ" });
    await expect(toolbar).toBeVisible();
    const trendTool = toolbar.locator('button[title="วาดเส้นแนวโน้ม"]');
    await expect(trendTool).toBeVisible();
    await expect(trendTool).toBeEnabled();
    await trendTool.click();
    await expect(trendTool).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".luna-drawing-instruction")).toContainText("วาดเส้นแนวโน้ม");
  });
});

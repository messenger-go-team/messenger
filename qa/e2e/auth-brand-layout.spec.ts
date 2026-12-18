import { expect, test } from "@playwright/test";

// Pre-#277 layout coordinates (CSS px). Only the artwork inside the brand slot may move.
const layouts = [
  { width: 375, headingTop: 266, cardTop: 338, logoTop: 58, logoWidth: 160 },
  { width: 768, headingTop: 282, cardTop: 354, logoTop: 107, logoWidth: 196 },
  { width: 1080, headingTop: 298, cardTop: 370, logoTop: 70, logoWidth: 222 },
  { width: 1440, headingTop: 298, cardTop: 370, logoTop: 70, logoWidth: 222 },
];

test("new web logo keeps the auth heading and card at their existing positions", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 900 });
  await page.goto("/app/login");
  const heading = page.getByRole("heading", { name: "Вход", exact: true });
  const card = page.locator('[data-slot="auth-card"]');
  const logo = page.getByRole("img", { name: "Tiding", exact: true });
  await expect(heading).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Войти", exact: true }),
  ).toBeVisible();
  await logo.evaluate((image: HTMLImageElement) => image.decode());
  await page.evaluate(() => document.fonts.ready);

  for (const { width, headingTop, cardTop, logoTop, logoWidth } of layouts) {
    await test.step(`auth layout at ${width}px`, async () => {
      await page.setViewportSize({ width, height: 900 });
      await expect
        .poll(async () => ({
          headingTop: (await heading.boundingBox())?.y,
          cardTop: (await card.boundingBox())?.y,
          logoTop: (await logo.boundingBox())?.y,
          logoWidth: (await logo.boundingBox())?.width,
        }))
        .toEqual({ headingTop, cardTop, logoTop, logoWidth });
    });
  }

  await page.setViewportSize({ width: 375, height: 480 });
  const submit = page.getByRole("button", { name: "Войти", exact: true });
  await submit.scrollIntoViewIfNeeded();
  await expect(submit).toBeInViewport();
  const screen = page.locator('[data-slot="auth-screen"]');
  await expect
    .poll(() =>
      screen.evaluate(
        (node) => node.scrollTop > 0 && node.scrollWidth === node.clientWidth,
      ),
    )
    .toBe(true);
});

test("short mobile sign-in fits the consent and keeps it scrollable with the keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 900 });
  await page.goto("/app/login");
  const screen = page.locator('[data-slot="auth-screen"]');
  const heading = page.getByRole("heading", { name: "Вход", exact: true });
  const logo = page.getByRole("img", { name: "Tiding", exact: true });
  const footer = screen.locator('[data-slot="auth-footer"]');
  const consent = "Нажимая «Вход» вы принимаете политику конфиденциальности, пользовательское соглашение и правило персональных рекомендаций";
  await expect(heading).toBeVisible();
  await logo.evaluate((image: HTMLImageElement) => image.decode());
  await page.evaluate(() => document.fonts.ready);
  const waitForShellHeight = (height: number) => expect.poll(() =>
    screen.evaluate((node) => node.clientHeight),
  ).toBe(height);

  for (const [width, height] of [[375, 660], [390, 670]]) {
    await test.step(`usable browser viewport ${width}×${height}`, async () => {
      await page.setViewportSize({ width, height });
      await waitForShellHeight(height);
      await expect.poll(async () => ({
        heading: (await heading.boundingBox())?.y,
        logo: (await logo.boundingBox())?.y,
      })).toEqual({ heading: 178, logo: 58 });
      await expect(logo).toBeInViewport({ ratio: 1 });
      await expect(footer).toHaveText(consent);
      await expect(footer).toBeInViewport({ ratio: 1 });
      const bottom = (await footer.boundingBox())!;
      expect(height - (bottom.y + bottom.height)).toBeGreaterThanOrEqual(20);
      await expect.poll(() => footer.evaluate((element) => {
        const firstText = element.firstChild!;
        const intro = document.createRange();
        intro.selectNodeContents(firstText);
        const lines = [...intro.getClientRects()];
        const phrase = [...element.querySelector("span")!.getClientRects()];
        return {
          belowPreviousLine: phrase[0].top > lines.at(-1)!.top,
          intact: phrase.length === 1,
        };
      })).toEqual({ belowPreviousLine: true, intact: true });
    });
  }

  // Keep the footer visible across the browser chrome transition and do
  // not suddenly move the form when Safari gives/takes one pixel.
  let previous: { height: number; top: number } | undefined;
  for (const height of [660, 680, 720, 768, 769, 802, 843, 860, 861, 900]) {
    await page.setViewportSize({ width: 375, height });
    await waitForShellHeight(height);
    const geometry = await screen.evaluate((node) => {
      const area = node.getBoundingClientRect();
      const title = node.querySelector("h1")!.getBoundingClientRect();
      const consent = node.querySelector('[data-slot="auth-footer"]')!.getBoundingClientRect();
      return { bottomMargin: area.bottom - consent.bottom, top: title.top };
    });
    expect(geometry.bottomMargin).toBeGreaterThanOrEqual(20);
    if (previous) {
      expect(geometry.top).toBeGreaterThanOrEqual(previous.top);
      expect(geometry.top - previous.top).toBeLessThanOrEqual(height - previous.height + 1);
    }
    previous = { height, top: geometry.top };
  }

  // Safari can keep a taller layout viewport while its chrome shrinks the
  // visual viewport. The compact layout must react to the actual shell.
  await page.setViewportSize({ width: 375, height: 900 });
  await expect.poll(async () => (await heading.boundingBox())?.y).toBe(266);
  const simulateVisualHeight = (height: number) => page.evaluate((height) => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, "height", { configurable: true, value: height });
    viewport.dispatchEvent(new Event("resize"));
  }, height);
  await simulateVisualHeight(660);
  await expect.poll(async () => (await heading.boundingBox())?.y).toBe(178);
  await expect(footer).toBeInViewport({ ratio: 1 });

  const password = page.getByLabel("Пароль", { exact: true });
  await password.focus();
  await simulateVisualHeight(320);
  await footer.scrollIntoViewIfNeeded();
  await expect(footer).toBeInViewport({ ratio: 1 });
  await expect(password).toBeFocused();
  await expect.poll(() => screen.evaluate((node) =>
    node.scrollTop > 0 && node.scrollWidth === node.clientWidth,
  )).toBe(true);

  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Reflect.deleteProperty(viewport, "height");
    viewport.dispatchEvent(new Event("resize"));
  });
  await page.setViewportSize({ width: 320, height: 568 });
  await waitForShellHeight(568);
  await footer.scrollIntoViewIfNeeded();
  await expect(footer).toBeInViewport({ ratio: 1 });
  await expect.poll(() => screen.evaluate((node) => node.scrollWidth === node.clientWidth)).toBe(true);
});

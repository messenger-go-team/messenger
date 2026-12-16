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

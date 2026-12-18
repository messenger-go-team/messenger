import { expect, test, type Locator } from "@playwright/test";
import { login, register } from "./fixtures";

const emptyBorder = "rgb(226, 232, 240)";
const filledBorder = "rgb(148, 163, 184)";
const keyboardBorder = "rgb(100, 116, 139)";

async function expectSingleBorder(input: Locator, color: string) {
  await expect(input).toHaveCSS("border-color", color);
  await expect(input).toHaveCSS("border-width", "1px");
  await expect(input).toHaveCSS("outline-style", "none");
  await expect(input).toHaveCSS("border-radius", "12px");
  await expect(input).toHaveCSS("height", "44px");
  await expect
    .poll(() =>
      input.evaluate((element) =>
        (
          getComputedStyle(element).boxShadow.match(/-?\d+(?:\.\d+)?px/g) ?? []
        ).every((distance) => Number.parseFloat(distance) === 0),
      ),
    )
    .toBe(true);
}

test("compact list searches keep one border for empty, filled and keyboard states", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const account = await register(request);
  await login(page, account);

  const nav = page.getByRole("navigation", { name: "Основная навигация" });
  for (const [heading, searchName, buttonName] of [
    ["Чаты", "Поиск по логину", "Новый чат"],
    ["Контакты", "Поиск контактов и людей", "Найти человека"],
  ] as const) {
    const link = nav.getByRole("link", { name: heading, exact: true });
    if (await link.isVisible()) await link.click();
    const field = page.getByRole("searchbox", {
      name: searchName,
      exact: true,
    });
    const trigger = page.getByRole("button", { name: buttonName, exact: true });
    await expect(field).toBeVisible();

    for (const viewport of [
      { width: 375, height: 812 },
      { width: 768, height: 1024 },
    ]) {
      await page.setViewportSize(viewport);
      await field.fill("");
      await field.blur();
      await expectSingleBorder(field, emptyBorder);
      await field.click();
      await expectSingleBorder(field, emptyBorder);
      await field.fill("sample_user");
      await expectSingleBorder(field, filledBorder);
      await field.blur();
      await expectSingleBorder(field, filledBorder);

      await field.fill("");
      await field.blur();
      await trigger.focus();
      await page.keyboard.press("Tab");
      await expect(field).toBeFocused();
      await expectSingleBorder(field, keyboardBorder);
      await page.keyboard.type("sample_user");
      await expectSingleBorder(field, filledBorder);
    }
  }
});

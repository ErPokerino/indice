import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("l’aspetto segue il sistema, si cambia da Configurazione e rispetta il contrasto", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("indice.guide.v1", "1"));
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.goto("/");
  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-theme", "dark");
  await expect(page.getByRole("button", { name: /^Tema (chiaro|scuro)$/ })).toHaveCount(0);

  await page.getByRole("button", { name: "Configurazione", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configurazione" });
  await dialog.getByRole("combobox", { name: "Tema dell’interfaccia" }).click();
  await page.getByRole("option", { name: "Chiaro" }).click();
  await expect(root).toHaveAttribute("data-theme", "light");
  await page.reload();
  await expect(root).toHaveAttribute("data-theme", "light");

  await page.getByRole("button", { name: "Configurazione", exact: true }).click();
  await dialog.getByRole("combobox", { name: "Tema dell’interfaccia" }).click();
  await page.getByRole("option", { name: "Sistema" }).click();
  await expect(root).toHaveAttribute("data-theme", "dark");
  await expect(dialog.getByRole("button", { name: "Salva configurazione" })).toBeDisabled();

  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(root).toHaveAttribute("data-theme", colorScheme);
    const { violations } = await new AxeBuilder({ page }).include("[role=dialog]").withRules(["color-contrast", "label", "button-name"]).analyze();
    expect(violations.map(({ id, nodes }) => ({ id, targets: nodes.map((node) => node.target) }))).toEqual([]);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  const { violations } = await new AxeBuilder({ page }).withRules(["color-contrast", "button-name", "label"]).analyze();
  expect(violations.map(({ id, nodes }) => ({ id, targets: nodes.map((node) => node.target) }))).toEqual([]);
});

test("la schermata vuota in tema scuro rispetta il contrasto del marchio", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("indice.guide.v1", "1"));
  await page.goto("/");
  await page.getByRole("button", { name: "Configurazione" }).click();
  const dialog = page.getByRole("dialog", { name: "Configurazione" });
  await dialog.getByRole("combobox", { name: "Tema dell’interfaccia" }).click();
  await page.getByRole("option", { name: "Scuro" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.route("**/api/studio", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, matters: [], sessions: [] } });
  });
  await page.reload();
  await expect(page.locator(".empty-workspace")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const { violations } = await new AxeBuilder({ page }).withRules(["color-contrast", "button-name", "label"]).analyze();
  expect(violations.map(({ id, nodes }) => ({ id, targets: nodes.map((node) => node.target) }))).toEqual([]);
});

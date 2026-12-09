// Screenshots of the running app with headless Chrome (puppeteer-core + the locally installed Chrome).
// Usage: npm run dev   (in another terminal)   then   npm run shots [-- http://localhost:3217]
import puppeteer from "puppeteer-core";
import { existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = process.argv[2] ?? "http://localhost:3217";
const OUT = fileURLToPath(new URL("../screenshots/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const CHROME = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
].find((p) => p && existsSync(p));

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox", "--hide-scrollbars"] });

async function shot(name, { url = "/", width = 1440, height = 900, full = false, wait, scrollTo } = {}) {
  const page = await browser.newPage();
  page.on("console", (m) => { if (m.type() === "error") console.log("  [console]", m.text()); });
  page.on("pageerror", (e) => console.log("  [pageerror]", e.message));
  await page.setViewport({ width, height, deviceScaleFactor: 2 });
  await page.goto(BASE + url, { waitUntil: "networkidle0" });
  if (wait) await page.waitForSelector(wait, { timeout: 30_000 });
  await new Promise((r) => setTimeout(r, 1300)); // let the reveal and gauge transitions settle
  if (scrollTo) {
    await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (el) window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 72);
    }, scrollTo);
    await new Promise((r) => setTimeout(r, 300));
  }
  if (full) { await page.evaluate(() => window.scrollTo(0, 0)); await new Promise((r) => setTimeout(r, 300)); }
  const w = await page.evaluate(() => document.documentElement.scrollWidth);
  if (w > width) console.log(`  [overflow] ${name}: page is ${w}px wide at ${width}px viewport`);
  await page.screenshot({ path: OUT + name, fullPage: full });
  console.log("saved", OUT + name);
  await page.close();
}

await shot("01-initial.png");
await shot("02-allow-fair-swap.png", { url: "/?scenario=fair", wait: ".verdict.allow", full: true });
await shot("03-block-poisoned-route.png", { url: "/?scenario=poisoned", wait: ".verdict.block", full: true });
await shot("04-block-prompt-injection.png", { url: "/?scenario=injection", wait: ".verdict.block", full: true });
await shot("05-block-newest-pool.png", { url: "/?scenario=newest", wait: ".verdict:not(.idle)", full: true });
await shot("06-mobile-375.png", { url: "/?scenario=poisoned", width: 375, height: 812, wait: ".verdict.block", full: true });
await shot("07-how-it-works.png", { scrollTo: "#agents" });
await shot("08-how-it-works-2.png", { scrollTo: "#how" });
await browser.close();

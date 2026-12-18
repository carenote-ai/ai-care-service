#!/usr/bin/env node
// 브라우저 안에서 도는 비교 코드(page.evaluate)가 섞여 있어 tsconfig의 타입 검사 대상에서 뺐습니다.
// 부품 목록 화면의 스크린샷 비교 (#212 할 일 2).
//   pnpm ui:snap          부품 목록 화면을 화면 모드 2개 × 글자 크기 5단계로 찍어 snapshots/의 기준 그림과 비교하고, 다른 부품을 보여 줍니다.
//   pnpm ui:snap:update   기준 그림을 지금 화면으로 바꿉니다(디자인을 일부러 바꾼 뒤).
// 브라우저(Chrome)가 필요해서 `pnpm verify`에는 넣지 않습니다. Chrome 위치는 CHROME_PATH로 줄 수 있습니다.
// 그림은 폰 너비(360px) 틀의 구역(`<section>`)마다 한 장씩 `snapshots/<화면 모드>-<글자 크기>/<구역>.png`로 둡니다.
// 글자 모양이 기계마다 조금 달라서, 한 구역에서 색이 달라진 픽셀이 PIXEL_LIMIT개 이상일 때만 다르다고 봅니다.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { createServer } from "vite";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SNAP_DIR = join(ROOT, "snapshots");
const DIFF_DIR = join(ROOT, ".snap-diff");
const MODES = ["default", "high-contrast"];
const SCALES = [0.9, 1, 1.1, 1.3, 1.5];
/** 두 그림의 같은 자리 색이 이 값(0~255)보다 더 벌어지면 다른 픽셀로 셉니다. */
const CHANNEL_TOLERANCE = 24;
/** 부품 구역 하나에서 다른 픽셀이 이만큼 이상이면 바뀐 것으로 봅니다. */
const PIXEL_LIMIT = 40;
const VIEWPORT = { width: 400, height: 900, deviceScaleFactor: 1 };

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
];

function findChrome() {
  const found = CHROME_CANDIDATES.find((p) => p && existsSync(p));
  if (!found) {
    console.error("Chrome을 찾지 못했습니다. CHROME_PATH에 Chrome 실행 파일 경로를 주세요.");
    process.exit(2);
  }
  return found;
}

/**
 * 한 조합(화면 모드·글자 크기)의 구역별 그림을 찍습니다.
 * @param {import("puppeteer-core").Page} page
 * @returns {Promise<Map<string, Buffer>>}
 */
async function shoot(page, base, mode, scale) {
  // 비교용 탭이 앞에 있으면 이 탭이 배경이 되어 그림이 찍히지 않으므로 항상 앞으로 가져옵니다.
  await page.bringToFront();
  await page.goto(`${base}/?mode=${mode}&scale=${scale}&frame=phone`, { waitUntil: "networkidle0" });
  await page.waitForSelector("[data-catalog-ready]");
  await page.evaluate(() => document.fonts.ready);
  // 위 막대는 화면에 붙어 다녀 구역 그림에 끼어들므로 숨깁니다.
  await page.addStyleTag({ content: ".cn-catalog-bar{display:none!important}" });
  const shots = new Map();
  for (const handle of await page.$$("[data-catalog-section]")) {
    const id = await handle.evaluate((el) => el.getAttribute("data-catalog-section") ?? "");
    shots.set(id, Buffer.from(await handle.screenshot({ type: "png" })));
  }
  return shots;
}

/**
 * 브라우저 안에서 두 PNG를 비교합니다. 반환: 다른 픽셀 수(크기가 다르면 -1)와, 다른 곳을 빨갛게 칠한 그림.
 * @param {import("puppeteer-core").Page} page
 */
async function compare(page, basePng, nowPng) {
  return page.evaluate(
    async (a, b, tol) => {
      const load = async (b64) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const c = document.createElement("canvas");
        c.width = img.width;
        c.height = img.height;
        const ctx = c.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        return { ctx, w: img.width, h: img.height };
      };
      const A = await load(a);
      const B = await load(b);
      const out = document.createElement("canvas");
      out.width = B.w;
      out.height = B.h;
      const octx = out.getContext("2d");
      octx.drawImage(B.ctx.canvas, 0, 0);
      if (A.w !== B.w || A.h !== B.h) {
        octx.fillStyle = "rgba(255,0,0,0.35)";
        octx.fillRect(0, 0, B.w, B.h);
        return { changed: -1, size: `${A.w}x${A.h} → ${B.w}x${B.h}`, diff: out.toDataURL("image/png").split(",")[1] };
      }
      const da = A.ctx.getImageData(0, 0, A.w, A.h).data;
      const db = B.ctx.getImageData(0, 0, B.w, B.h).data;
      const mark = octx.createImageData(B.w, B.h);
      let changed = 0;
      for (let i = 0; i < da.length; i += 4) {
        const d = Math.max(Math.abs(da[i] - db[i]), Math.abs(da[i + 1] - db[i + 1]), Math.abs(da[i + 2] - db[i + 2]));
        if (d > tol) {
          changed++;
          mark.data[i] = 255;
          mark.data[i + 3] = 255;
        }
      }
      if (changed) {
        const tmp = document.createElement("canvas");
        tmp.width = B.w;
        tmp.height = B.h;
        tmp.getContext("2d").putImageData(mark, 0, 0);
        octx.globalAlpha = 0.6;
        octx.drawImage(tmp, 0, 0);
      }
      return { changed, size: "", diff: out.toDataURL("image/png").split(",")[1] };
    },
    basePng.toString("base64"),
    nowPng.toString("base64"),
    CHANNEL_TOLERANCE,
  );
}

async function main() {
  const update = process.argv.includes("--update");
  if (!update && !existsSync(SNAP_DIR)) {
    console.error("기준 그림이 없습니다. `pnpm ui:snap:update`로 먼저 만드세요.");
    process.exitCode = 2;
    return;
  }
  const server = await createServer({
    configFile: join(ROOT, "catalog", "vite.config.ts"),
    server: { port: 0, strictPort: false },
    logLevel: "error",
  });
  await server.listen();
  const base = server.resolvedUrls?.local[0]?.replace(/\/$/, "");
  if (!base) throw new Error("부품 목록 서버 주소를 알 수 없습니다.");
  const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ["--no-sandbox", "--force-color-profile=srgb", "--font-render-hinting=none"] });
  let differs = false;
  try {
    const page = await browser.newPage();
    await page.setViewport(VIEWPORT);
    await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
    await page.evaluateOnNewDocument(() => {
      document.addEventListener("DOMContentLoaded", () => {
        const style = document.createElement("style");
        style.textContent = "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}";
        document.head.appendChild(style);
      });
    });
    const tool = await browser.newPage();
    if (update) rmSync(SNAP_DIR, { recursive: true, force: true });
    else rmSync(DIFF_DIR, { recursive: true, force: true });
    for (const mode of MODES) {
      for (const scale of SCALES) {
        const key = `${mode}-${scale}`;
        const shots = await shoot(page, base, mode, scale);
        const dir = join(SNAP_DIR, key);
        if (update) {
          mkdirSync(dir, { recursive: true });
          for (const [id, png] of shots) writeFileSync(join(dir, `${id}.png`), png);
          console.log(`기준 그림 저장: ${key} (${shots.size}장)`);
          continue;
        }
        const old = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".png")).map((f) => f.slice(0, -4)) : [];
        const problems = [];
        for (const [id, png] of shots) {
          const file = join(dir, `${id}.png`);
          if (!existsSync(file)) {
            problems.push(`${id}(새로 생김)`);
            continue;
          }
          const r = await compare(tool, readFileSync(file), png);
          if (r.changed >= PIXEL_LIMIT || r.changed < 0) {
            problems.push(r.changed < 0 ? `${id}(크기 바뀜 ${r.size})` : `${id}(바뀐 픽셀 ${r.changed})`);
            mkdirSync(join(DIFF_DIR, key), { recursive: true });
            writeFileSync(join(DIFF_DIR, key, `${id}.png`), Buffer.from(r.diff, "base64"));
          }
        }
        for (const id of old) if (!shots.has(id)) problems.push(`${id}(없어짐)`);
        if (problems.length === 0) console.log(`${key}: 차이 없음`);
        else {
          differs = true;
          console.log(`${key}: 다른 곳 ${problems.length}곳 — ${problems.join(", ")}`);
        }
      }
    }
    if (!update && differs) console.log(`\n차이를 빨갛게 칠한 그림: ${DIFF_DIR}\n의도한 변경이면 \`pnpm ui:snap:update\`로 기준 그림을 바꿉니다.`);
  } finally {
    await browser.close();
    await server.close();
  }
  if (differs) process.exitCode = 1;
}

await main();

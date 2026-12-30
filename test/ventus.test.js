/**
 * Pruebas de Ventus: levantan el servidor y usan la página en un Chrome real, sin ventana.
 * Uso: npm test   (necesita Google Chrome instalado)
 */
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const { chromium } = require("playwright-core");

const PORT = process.env.TEST_PORT || 8123;
const BASE = `http://localhost:${PORT}`;
let server, browser;

before(async () => {
  server = spawn(process.execPath, ["server.js"], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, PORT, GFS_UPDATE: "off" },
    stdio: "ignore",
  });
  for (let i = 0; i < 50; i++) {
    if (await fetch(`${BASE}/health`).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  browser = await chromium.launch({ channel: "chrome" });
});

after(async () => {
  if (browser) await browser.close();
  if (server) server.kill();
});

/** Abre la página y espera a que el viento esté dibujado. */
async function open(t, hash = "", prepare = async () => {}) {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  t.after(() => page.close());
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.errors = errors;
  await prepare(page);
  await page.goto(BASE + "/" + hash);
  await windReady(page);
  return page;
}

const windReady = (page) => page.waitForFunction(() => {
  const c = document.querySelector("#overlay");
  const d = c.getContext("2d").getImageData(c.width / 2 - 20, c.height / 2 - 20, 40, 40).data;
  return d.some((v) => v > 0);
}, null, { timeout: 15000 });

const setSlider = (page, id, value) => page.evaluate(([id, value]) => {
  const el = document.querySelector(id);
  el.value = value;
  el.dispatchEvent(new Event("input"));
}, [id, value]);

const click = (page, selector) => page.evaluate((s) =>
  document.querySelector(s).dispatchEvent(new MouseEvent("click", { bubbles: true })), selector);

const overlayHash = (page) => page.evaluate(() => {
  const c = document.querySelector("#overlay");
  return c.getContext("2d").getImageData(0, 0, c.width, c.height).data.reduce((h, v) => (h * 31 + v) | 0, 0);
});

test("el servidor responde y no acepta subidas", async () => {
  const status = await fetch(`${BASE}/api/status`);
  assert.equal((await status.json()).status, "ok");
  assert.equal(status.headers.get("cache-control"), "no-store");
  assert.equal((await fetch(`${BASE}/api/screenshot`, { method: "POST" })).status, 404);
});

test("la página carga sin errores", async (t) => {
  const page = await open(t);
  assert.match(await page.textContent("#data-date"), /^\d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
  assert.deepEqual(page.errors, []);
});

test("SCALE cambia el grosor al instante", async (t) => {
  const page = await open(t);
  await page.evaluate(() => {
    const stroke = CanvasRenderingContext2D.prototype.stroke;
    CanvasRenderingContext2D.prototype.stroke = function (...args) {
      window.lastLineWidth = this.lineWidth;
      return stroke.apply(this, args);
    };
  });
  await setSlider(page, "#particle-scale-slider", 5);
  await page.waitForFunction(() => window.lastLineWidth === 5, null, { timeout: 2000 });
});

test("BLUR se puede deshacer", async (t) => {
  const page = await open(t);
  const original = await overlayHash(page);
  await setSlider(page, "#blur-slider", 20);
  await page.waitForTimeout(500);
  assert.notEqual(await overlayHash(page), original);
  await setSlider(page, "#blur-slider", 0);
  await page.waitForTimeout(500);
  assert.equal(await overlayHash(page), original);
});

test("BLUR no hace parpadear ni desplaza la imagen", async (t) => {
  const page = await open(t);
  const centroid = () => page.evaluate(() => {
    const c = document.querySelector("#overlay"), d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let sx = 0, sy = 0, n = 0;
    for (let i = 3; i < d.length; i += 4) {
      const p = (i - 3) / 4;
      sx += d[i] * (p % c.width); sy += d[i] * ((p / c.width) | 0); n += d[i];
    }
    return [sx / n, sy / n];
  });
  const sharp = await centroid();
  await setSlider(page, "#blur-slider", 20);
  await page.waitForTimeout(2500);
  const blurred = await centroid();
  t.diagnostic(`desplazamiento: ${blurred.map((v, i) => (v - sharp[i]).toFixed(2))} px`);
  blurred.forEach((v, i) => assert.ok(Math.abs(v - sharp[i]) < 1, `la capa se corrió ${v - sharp[i]} px`));

  // Cuánto cambia la capa de partículas de un cuadro al siguiente, en relación con su brillo.
  const flicker = await page.evaluate(async () => {
    const c = document.querySelector("#animation"), g = c.getContext("2d");
    const grab = () => g.getImageData(c.width / 2 - 100, c.height / 2 - 100, 200, 200).data;
    const changes = [];
    let last = grab();
    for (let n = 0; n < 24; n++) {
      await new Promise((r) => setTimeout(r, 40));
      const now = grab();
      let difference = 0, total = 0;
      for (let i = 3; i < now.length; i += 4) { difference += Math.abs(now[i] - last[i]); total += now[i]; }
      changes.push(difference / Math.max(total, 1));
      last = now;
    }
    return Math.max(...changes);
  });
  t.diagnostic(`cambio máximo entre cuadros: ${(flicker * 100).toFixed(1)}%`);
  assert.ok(flicker < 0.08, `las partículas parpadean: ${flicker}`);
});

test("BLUR se ve continuo, sin cuadraditos, en pantallas Retina", async (t) => {
  const context = await browser.newContext({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 2 });
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(BASE);
  await windReady(page);
  // Guarda la capa nítida y la desenfoca acá, para comparar con lo que muestra la página.
  await page.evaluate(() => {
    const c = document.querySelector("#overlay"), g = document.createElement("canvas").getContext("2d");
    g.canvas.width = 1600; g.canvas.height = 1200;
    g.filter = "blur(16px)";
    g.drawImage(c, 0, 0, 1600, 1200);
    window.expected = g.canvas;
  });
  await setSlider(page, "#blur-slider", 20);
  await page.waitForTimeout(600);
  const result = await page.evaluate(() => {
    const c = document.querySelector("#overlay");
    const pixels = (source) => {
      const g = document.createElement("canvas").getContext("2d");
      g.canvas.width = 1600; g.canvas.height = 1200;
      g.fillRect(0, 0, 1600, 1200);
      g.drawImage(source, 0, 0, 1600, 1200);
      return g.getImageData(600, 400, 400, 400).data;
    };
    const a = pixels(c), b = pixels(window.expected);
    return {
      size: [c.width, c.height],
      css: c.getBoundingClientRect().width,
      difference: a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length,
    };
  });
  t.diagnostic(`diferencia con un blur continuo: ${result.difference.toFixed(2)}`);
  assert.ok(result.difference < 0.3, `el blur no es continuo: ${result.difference}`);
  assert.deepEqual(result.size, [1600, 1200]);
  assert.equal(result.css, 800);
});

test("en la proyección E, arrastrar mueve la cámara sin deformar el mapa", async (t) => {
  const page = await open(t, "#current/wind/surface/level/equirectangular");
  const shape = () => page.evaluate(() => {
    const box = document.querySelector("#sphere").getBBox();
    // Trazo de las costas relativo al mapa, redondeado: no debe cambiar al mover la cámara.
    const points = document.querySelector(".coastline").getAttribute("d").match(/-?[\d.]+,-?[\d.]+/g).slice(0, 3000)
      .map((p) => p.split(",").map(Number)).map(([x, y]) => [x - box.x, y - box.y]);
    return { x: box.x, y: box.y, width: box.width, height: box.height, points };
  });
  const before = await shape();
  await page.mouse.move(400, 300);
  await page.mouse.down();
  await page.mouse.move(460, 330, { steps: 5 });
  await page.mouse.move(500, 370, { steps: 5 });
  await page.mouse.up();
  await page.waitForFunction(() => /equirectangular=/.test(location.hash), null, { timeout: 4000 });
  await windReady(page);
  const after = await shape();
  const near = (a, b, tolerance = 0.5) => assert.ok(Math.abs(a - b) <= tolerance, `${a} ≠ ${b}`);
  near(after.x - before.x, 100);
  near(after.y - before.y, 70);
  near(after.width, before.width);
  near(after.height, before.height);
  assert.equal(after.points.length, before.points.length);
  after.points.forEach((p, i) => { near(p[0], before.points[i][0]); near(p[1], before.points[i][1]); });

  // La vista se recupera desde el enlace, y el zoom mantiene el centro.
  const other = await open(t, new URL(page.url()).hash);
  const box = await other.evaluate(() => { const b = document.querySelector("#sphere").getBBox(); return [b.x, b.y]; });
  near(box[0], after.x, 2);
  near(box[1], after.y, 2);
  const center = () => other.url().match(/equirectangular=([-\d.]+),([-\d.]+),([\d.]+)/).slice(1).map(Number);
  const [lon, lat, scale] = center();
  await other.mouse.move(400, 300);
  await other.mouse.wheel(0, -300);
  await other.waitForFunction((s) => +location.hash.match(/equirectangular=[^,]+,[^,]+,([\d.]+)/)[1] > s, scale, { timeout: 4000 });
  near(center()[0], lon, 0.02);
  near(center()[1], lat, 0.02);
  assert.deepEqual(page.errors.concat(other.errors), []);
});

test("los ajustes se guardan en la URL y se recuperan", async (t) => {
  const page = await open(t);
  await setSlider(page, "#brightness-slider", 150);
  await setSlider(page, "#blur-slider", 2.5);
  await page.waitForFunction(() => location.hash.includes("img=150,100,2.5,1"), null, { timeout: 3000 });

  const other = await open(t, new URL(page.url()).hash);
  assert.equal(await other.inputValue("#brightness-slider"), "150");
  assert.equal(await other.inputValue("#blur-slider"), "2.5");
  assert.match(await other.evaluate(() => document.querySelector("#display").style.filter), /brightness\(150%\)/);

  await click(other, "#reset-image");
  await other.waitForFunction(() => !location.hash.includes("img="), null, { timeout: 3000 });
  assert.equal(await other.inputValue("#brightness-slider"), "100");
});

test("una URL con valores inválidos no rompe la página", async (t) => {
  const page = await open(t, "#current/wind/surface/level/orthographic/img=9999,,-5");
  assert.equal(await page.inputValue("#brightness-slider"), "200");
  assert.equal(await page.inputValue("#contrast-slider"), "100");
  assert.equal(await page.inputValue("#blur-slider"), "0");
  assert.deepEqual(page.errors, []);
});

test("el mapa se adapta al tamaño de la ventana", async (t) => {
  const page = await open(t);
  await page.setViewportSize({ width: 1000, height: 500 });
  await page.waitForFunction(() => document.querySelector("#overlay").width === 1000, null, { timeout: 3000 });
  await windReady(page);
  assert.deepEqual(await page.evaluate(() => ["#map", "#animation", "#foreground"].map((s) => {
    const e = document.querySelector(s);
    return [+e.getAttribute("width"), +e.getAttribute("height")];
  })), [[1000, 500], [1000, 500], [1000, 500]]);
  assert.deepEqual(page.errors, []);
});

test("los datos nuevos se cargan solos", async (t) => {
  let fresh = false;
  const page = await open(t, "", async (page) => {
    await page.clock.install();
    await page.route("**/api/status*", (route) =>
      route.fulfill({ json: { lastGfsUpdate: fresh ? "2030-01-02T06:00:00.000Z" : null } }));
    await page.route("**/current-wind-*", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.forEach((r) => { r.header.refTime = fresh ? "2030-01-02T06:00:00.000Z" : "2026-05-29T06:00:00.000Z"; });
      await route.fulfill({ json: data });
    });
  });
  assert.equal(await page.textContent("#data-date"), "2026-05-29 06:00 UTC");
  fresh = true;
  await page.clock.runFor(16000);
  await page.waitForFunction(() =>
    document.querySelector("#data-date").textContent === "2030-01-02 06:00 UTC", null, { timeout: 10000 });
});

test("la captura incluye mapa y viento, en gris", async (t) => {
  const page = await open(t);
  const result = await page.evaluate(async () => {
    const href = await new Promise((resolve) => {
      HTMLAnchorElement.prototype.click = function () { resolve(this.href); };
      document.querySelector("#capture-screenshot").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const img = new Image();
    img.src = href;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width; c.height = img.height;
    const g = c.getContext("2d");
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let bright = 0, colored = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i] > 200) bright++;
      if (Math.abs(d[i] - d[i + 1]) > 3 || Math.abs(d[i] - d[i + 2]) > 3) colored++;
    }
    return { size: [c.width, c.height], bright, colored };
  });
  assert.deepEqual(result.size, [800, 600]);
  assert.ok(result.bright > 1000, `costas visibles: ${result.bright}`);
  assert.equal(result.colored, 0);
});

test("la captura coincide con lo que se ve", async (t) => {
  const page = await open(t, "#current/wind/surface/level/orthographic/img=120,130,0,1");
  // Sin las partículas, que cambian en cada cuadro.
  await page.addStyleTag({ content: "#details, #animation { display: none }" });
  await page.evaluate(() => { document.querySelector("#animation").classList.add("hidden"); });
  const screen = (await page.screenshot()).toString("base64");
  const difference = await page.evaluate(async (screen) => {
    const href = await new Promise((resolve) => {
      HTMLAnchorElement.prototype.click = function () { resolve(this.href); };
      document.querySelector("#capture-screenshot").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const [a, b] = await Promise.all(["data:image/png;base64," + screen, href].map(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = 800; c.height = 600;
      const g = c.getContext("2d");
      g.drawImage(img, 0, 0);
      return g.getImageData(0, 0, 800, 600).data;
    }));
    return a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length;
  }, screen);
  t.diagnostic(`diferencia media: ${difference.toFixed(2)} de 255`);
  assert.ok(difference < 2, `diferencia media ${difference}`);
});

test("REC en 2x graba un video que avanza y ocupa todo el cuadro", async (t) => {
  const page = await open(t);
  const result = await page.evaluate(async () => {
    const timer = document.querySelector("#recording-timer"), seen = new Set();
    new MutationObserver(() => seen.add(timer.textContent)).observe(timer, { childList: true });
    const click = (s) => document.querySelector(s).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const create = URL.createObjectURL;
    const blob = await new Promise((resolve) => {
      URL.createObjectURL = (b) => { if (b.type.startsWith("video")) resolve(b); return create.call(URL, b); };
      document.querySelector("#record-duration").value = "00:03";
      click('.rec-scale[data-scale="2"]');
      click("#record-screen");
    });
    const video = document.createElement("video");
    video.muted = true;
    video.src = create.call(URL, blob);
    await new Promise((ok, no) => { video.onloadeddata = ok; video.onerror = () => no(new Error("video ilegible")); });
    const w = video.videoWidth, h = video.videoHeight;
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const g = c.getContext("2d", { willReadFrequently: true });
    const frameAt = async (s) => {
      await new Promise((ok) => { video.onseeked = ok; video.currentTime = s; });
      g.drawImage(video, 0, 0);
      return g.getImageData(0, 0, w, h).data;
    };
    const a = await frameAt(0.5), b = await frameAt(2);
    let changed = 0;
    const lit = [0, 0, 0, 0];
    for (let i = 0; i < a.length; i += 4) {
      const p = i / 4, x = p % w, y = (p / w) | 0;
      if (Math.abs(a[i] - b[i]) > 20) changed++;
      if (b[i] > 20) lit[(y >= h / 2 ? 2 : 0) + (x >= w / 2 ? 1 : 0)]++;
    }
    return { size: [w, h], changed, lit: lit.map((n) => n / (w * h / 4)), timer: [...seen], type: blob.type };
  });
  t.diagnostic(JSON.stringify(result));
  assert.deepEqual(result.size, [1600, 1200]);
  assert.ok(result.changed > 1000, `el video está congelado (${result.changed} píxeles cambiaron)`);
  assert.ok(result.lit.every((v) => v > 0.2), `hay zonas vacías: ${result.lit}`);
  assert.ok(result.timer.length >= 3, `la cuenta regresiva no avanza: ${result.timer}`);
  assert.equal(await page.textContent("#record-screen"), "[REC]");
});

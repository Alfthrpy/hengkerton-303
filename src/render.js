import { chromium } from "playwright-core";
import { escapeHtml as esc } from "./format.js";
import { scoreClaims } from "./scoring.js";
import { buildDossierHtml } from "./template.js";

const MARGIN = { top: "20mm", bottom: "18mm", left: "18mm", right: "18mm" };
const MAX_PASSES = 4;
const RENDER_TIMEOUT_MS = Number(process.env.RENDER_TIMEOUT_MS ?? 30_000);
const MAX_CONCURRENCY = Number(process.env.MAX_CONCURRENCY ?? 3);
/** Batas keras ukuran PDF. Di atas ini -> PdfTooLargeError (HTTP 413 payload_too_large). */
export const PDF_MAX_BYTES = Number(process.env.PDF_MAX_BYTES ?? 25 * 1024 * 1024);
/** Di atas ambang ini gambar dikompres bertahap (default 80% dari batas keras). */
const PDF_SOFT_BYTES = Number(process.env.PDF_SOFT_BYTES ?? Math.floor(PDF_MAX_BYTES * 0.8));
/** Tangga kompresi: sisi terpanjang maksimum (px) dan kualitas JPEG. */
const SHRINK_STEPS = [
  { maxEdge: 1800, quality: 0.82 },
  { maxEdge: 1200, quality: 0.65 },
  { maxEdge: 800, quality: 0.5 },
];

export class PdfTooLargeError extends Error {
  constructor(bytes) {
    super(`PDF hasil render ${(bytes / 1024 / 1024).toFixed(1)} MB melebihi batas ${(PDF_MAX_BYTES / 1024 / 1024).toFixed(0)} MB walau gambar sudah dikompres`);
    this.name = "PdfTooLargeError";
  }
}

// ---- browser bersama + pembatas konkurensi ---------------------------------

let browserPromise = null;

function getBrowser() {
  if (!browserPromise) {
    browserPromise = chromium
      .launch({
        executablePath: process.env.CHROMIUM_PATH || undefined,
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      })
      .then((b) => {
        b.on("disconnected", () => {
          browserPromise = null;
        });
        return b;
      })
      .catch((err) => {
        browserPromise = null;
        throw err;
      });
  }
  return browserPromise;
}

export async function closeBrowser() {
  if (!browserPromise) return;
  const b = await browserPromise.catch(() => null);
  browserPromise = null;
  await b?.close();
}

let active = 0;
const waiters = [];
async function withSlot(fn) {
  if (active >= MAX_CONCURRENCY) await new Promise((r) => waiters.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiters.shift()?.();
  }
}

// ---- HTML -> PDF -----------------------------------------------------------

function headerTemplate(doc) {
  const style =
    "font-size:8pt;font-family:'Latin Modern Roman','Libertinus Serif','Liberation Serif',serif;color:#222;" +
    "width:100%;padding:0 18mm;display:flex;justify-content:space-between;";
  return `<div style="${style}"><span>${esc(doc.submission_id)} | ${esc(doc.seed_domain)}</span><span>Tim ${esc(doc.team.name)}</span></div>`;
}

function footerTemplate(doc) {
  const style =
    "font-size:8pt;font-family:'Latin Modern Roman','Libertinus Serif','Liberation Serif',serif;color:#888;" +
    "width:100%;padding:0 18mm;display:flex;justify-content:space-between;";
  return (
    `<div style="${style}"><span>${esc(doc.branding.footer)}</span>` +
    `<span>Halaman <span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`
  );
}

async function htmlToPdf(browser, html, doc) {
  const context = await browser.newContext({ javaScriptEnabled: false, offline: true });
  try {
    const page = await context.newPage();
    // Jaring pengaman: tidak ada request keluar selain data: URI.
    await page.route("**/*", (route) =>
      route.request().url().startsWith("data:") ? route.continue() : route.abort(),
    );
    await page.setContent(html, { waitUntil: "load", timeout: RENDER_TIMEOUT_MS });
    const pdf = await page.pdf({
      format: "A4",
      margin: MARGIN,
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: headerTemplate(doc),
      footerTemplate: footerTemplate(doc),
      outline: true,
      tagged: true,
    });
    return new Uint8Array(pdf);
  } finally {
    await context.close();
  }
}

// ---- outline PDF -> nomor halaman tiap heading -------------------------------

async function headingPages(pdf) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    data: pdf.slice(), // pdfjs mengambil alih buffer
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0,
  });
  const pdfDoc = await task.promise;
  try {
    const outline = (await pdfDoc.getOutline()) ?? [];
    const flat = [];
    const walk = (items) => {
      for (const it of items) {
        flat.push(it);
        if (it.items?.length) walk(it.items);
      }
    };
    walk(outline);

    const pages = [];
    for (const it of flat) {
      const dest = typeof it.dest === "string" ? await pdfDoc.getDestination(it.dest) : it.dest;
      if (!Array.isArray(dest)) throw new Error(`outline tanpa tujuan: ${it.title}`);
      pages.push((await pdfDoc.getPageIndex(dest[0])) + 1);
    }
    return { pages, numPages: pdfDoc.numPages };
  } finally {
    await task.destroy();
  }
}

/** Kecilkan satu gambar (data URI) lewat canvas Chromium. Mengembalikan data URI JPEG, atau aslinya bila gagal/tidak lebih kecil. */
async function shrinkImage(browser, dataUri, { maxEdge, quality }) {
  const context = await browser.newContext({ javaScriptEnabled: true, offline: true });
  try {
    const page = await context.newPage();
    await page.route("**/*", (route) => route.abort());
    await page.setContent("<!doctype html><html><body></body></html>");
    const out = await page.evaluate(
      async ({ src, maxEdge, quality }) => {
        const img = new Image();
        img.src = src;
        await img.decode();
        const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(img.naturalWidth * scale));
        c.height = Math.max(1, Math.round(img.naturalHeight * scale));
        const g = c.getContext("2d");
        g.fillStyle = "#fff"; // JPEG tanpa alpha
        g.fillRect(0, 0, c.width, c.height);
        g.drawImage(img, 0, 0, c.width, c.height);
        return c.toDataURL("image/jpeg", quality);
      },
      { src: dataUri, maxEdge, quality },
    );
    return typeof out === "string" && out.length < dataUri.length ? out : dataUri;
  } catch {
    return dataUri;
  } finally {
    await context.close();
  }
}

/** Salinan dokumen dengan semua gambar screenshot dikecilkan. */
async function shrinkDoc(browser, doc, step) {
  const cache = new Map();
  const sections = [];
  for (const sec of doc.sections) {
    const blocks = [];
    for (const b of sec.blocks) {
      if (b.type === "screenshot" && b.image) {
        if (!cache.has(b.image)) cache.set(b.image, await shrinkImage(browser, b.image, step));
        blocks.push({ ...b, image: cache.get(b.image) });
      } else {
        blocks.push(b);
      }
    }
    sections.push({ ...sec, blocks });
  }
  return { ...doc, sections };
}

/** Render beberapa pass sampai peta halaman bukti stabil. */
async function renderStable(browser, doc, scored) {
  let pageMap = new Map(); // refId -> halaman
  const pageOf = (refId) => pageMap.get(refId) ?? 1;

  for (let pass = 1; pass <= MAX_PASSES; pass++) {
    const built = buildDossierHtml(doc, scored, pageOf);
    const pdf = await htmlToPdf(browser, built.html, doc);
    const { pages, numPages } = await headingPages(pdf);

    if (pages.length !== built.headings.length) {
      throw new Error(
        `outline PDF (${pages.length}) tidak cocok dengan jumlah heading (${built.headings.length})`,
      );
    }
    const next = new Map();
    built.headings.forEach((key, i) => key && next.set(key, pages[i]));

    const stable = [...next].every(([k, v]) => pageMap.get(k) === v);
    pageMap = next;
    if (stable) return { ...built, pdf, pages: numPages };
  }
  throw new Error(`nomor halaman bukti tidak stabil setelah ${MAX_PASSES} pass`);
}

/**
 * Render dossier. Halaman bukti (kolom "Bukti" dan `evidence_page` di claims.json)
 * bergantung pada layout, sedangkan layout bergantung pada angka itu. Jadi render
 * diulang sampai petanya stabil (biasanya 2 pass).
 *
 * Bila PDF melewati ambang lunak (default 20 MB), gambar dikompres bertahap (resize + JPEG) dan dirender ulang;
 * bila tetap melewati batas keras (25 MB) -> PdfTooLargeError.
 *
 * @returns {{ pdf: Uint8Array, html: string, claims: object, claimsText: string, pages: number,
 *            warnings: object[], imagesCompressed: number }}
 */
export async function renderDossier(doc) {
  const scored = scoreClaims(doc.claims, doc.scoring);

  return withSlot(async () => {
    const browser = await getBrowser();
    let result = await renderStable(browser, doc, scored);
    let imagesCompressed = 0;
    const hasImages = doc.sections.some((s) => s.blocks.some((b) => b.type === "screenshot" && b.image));

    for (const step of SHRINK_STEPS) {
      if (result.pdf.length <= PDF_SOFT_BYTES || !hasImages) break;
      const shrunk = await shrinkDoc(browser, doc, step);
      result = await renderStable(browser, shrunk, scored);
      imagesCompressed++;
    }
    if (result.pdf.length > PDF_MAX_BYTES) throw new PdfTooLargeError(result.pdf.length);
    return { ...result, warnings: scored.warnings, imagesCompressed };
  });
}

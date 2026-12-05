import { readFileSync } from "node:fs";
import { escapeHtml as esc, inline, formatDateTime, formatDate } from "./format.js";
import { buildClaimsObject, formatClaimsJson } from "./claims.js";

const CSS = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

export const CLAIMS_SECTION_ID = "claims-json";

/**
 * Membuat HTML dossier.
 *
 * @param doc      input yang sudah divalidasi
 * @param scored   hasil scoreClaims()
 * @param pageOf   (refId) => nomor halaman; dipanggil untuk kolom "Bukti" dan claims.json
 * @returns {{ html: string, headings: (string|null)[], claims: object, claimsText: string }}
 *   `headings` = kunci (id atau null) tiap heading sesuai urutan dokumen, dipakai untuk
 *   memetakan outline PDF -> nomor halaman.
 */
export function buildDossierHtml(doc, scored, pageOf) {
  const headings = [];
  const h = (level, inner, key = null) => {
    headings.push(key);
    const idAttr = key ? ` id="a-${esc(key)}"` : "";
    return `<h${level}${idAttr}>${inner}</h${level}>`;
  };

  const claimsObj = buildClaimsObject(doc, scored, pageOf);
  const claimsText = formatClaimsJson(claimsObj);

  const parts = [];

  // ---- sampul ------------------------------------------------------------
  parts.push(`<header class="cover">
  <p class="event">${esc(doc.branding.title)}</p>
  <p class="sub">${esc(doc.branding.subtitle)}</p>
  ${h(1, "Dossier Temuan")}
  <p class="seed">${esc(doc.seed_domain)}</p>
</header>`);

  parts.push(
    kvTable(
      [
        ["Submission ID", esc(doc.submission_id)],
        ["Tim", `${esc(doc.team.name)} (${doc.team.members} anggota)`],
        ["Seed domain", esc(doc.seed_domain)],
        ["Kategori", esc(doc.category.label)],
        ["Waktu temuan", esc(formatDateTime(doc.found_at))],
        ["Waktu submit", esc(formatDateTime(doc.submitted_at))],
        ["Klaster", `${esc(doc.cluster.id)} (${doc.cluster.verified_domains} domain terverifikasi)`],
        ["Klasifikasi data", esc(doc.data_classification)],
      ],
      "meta",
    ),
  );

  parts.push(h(2, "Ringkasan", null), `<p>${inline(doc.summary)}</p>`);

  // ---- tabel klaim -------------------------------------------------------
  const claimRows = scored.claims
    .map(
      (c) =>
        `<tr><td class="mono">${esc(c.item_code)}</td><td>${inline(c.basis)}</td>` +
        `<td class="r">${c.effective_points}</td><td>Hal. ${pageOf(c.evidence_ref)}</td></tr>`,
    )
    .join("\n");
  parts.push(
    h(2, "Klaim item dan poin"),
    `<table class="claims">
<thead><tr><th>item_code</th><th>Dasar klaim</th><th class="r">Poin</th><th>Bukti</th></tr></thead>
<tbody>
${claimRows}
</tbody>
<tfoot>
<tr class="sum first"><td colspan="2" class="r">Total klaim</td><td class="r">${scored.total}</td><td></td></tr>
<tr class="sum"><td colspan="2" class="r">Setelah cap ${scored.cap} poin/klaster</td><td class="r">${scored.capped}</td><td></td></tr>
</tfoot>
</table>`,
  );
  for (const c of scored.claims.filter((x) => x.adjustment)) {
    parts.push(
      `<p class="note">${esc(c.item_code)} dihitung 0 poin (diklaim ${c.points}): ${esc(c.adjustment)}.</p>`,
    );
  }
  if (scored.overCap) {
    parts.push(
      `<p class="note">Total di atas batas cap. Sesuai ${esc(doc.scoring.handbook_ref)}, skor yang berlaku adalah ${scored.capped}.</p>`,
    );
  }

  if (doc.integrity.length) {
    parts.push(
      h(2, "Pernyataan integritas"),
      `<ul>${doc.integrity.map((t) => `<li>${inline(t)}</li>`).join("")}</ul>`,
    );
  }

  // ---- metode (otomatis dari tools_used dan ai_used) -----------------------
  const method = [];
  if (doc.tools_used.length) method.push(`Alat bantu: ${doc.tools_used.map((t) => `<code>${esc(t)}</code>`).join(", ")}.`);
  method.push(
    `Model AI yang digunakan: ${doc.ai_used.map((t) => `<code>${esc(t)}</code>`).join(", ")}.` +
      (doc.ai_role ? ` ${inline(doc.ai_role)}` : ""),
  );
  // Tampil di awal halaman blok claims.json (satu halaman dengannya), bukan di sampul yang sudah penuh.
  const methodHtml = h(2, "Metode") + `<p>${method.join(" ")}</p>`;

  // ---- bagian 1: claims.json (otomatis) ----------------------------------
  const clusterNote =
    doc.cluster_claim_note ??
    (doc.cluster_claim.length < doc.cluster.verified_domains
      ? `Klaim klaster hanya berisi ${doc.cluster_claim.length} domain karena keterbatasan ruang dokumen. ` +
        `Anggota klaster lengkap (${doc.cluster.verified_domains} domain) diverifikasi oleh panitia dari sinyal yang sama.`
      : null);

  parts.push(
    `<section class="sec break">` +
      methodHtml +
      h(2, "1. Blok klaim terstruktur (<code>claims.json</code>)", CLAIMS_SECTION_ID) +
      `<p>Blok berikut disalin persis dari <code>claims.json</code> yang dikirim bersama dossier. ` +
      `Pipeline panitia membandingkan setiap klaim dengan halaman bukti di dokumen ini dan dengan hasil ` +
      `pengambilan ulang oleh server panitia.</p>` +
      `<pre class="code keep">${esc(claimsText)}</pre>` +
      (clusterNote ? `<p class="note">${inline(clusterNote)}</p>` : "") +
      `</section>`,
  );

  // ---- bagian pengguna ---------------------------------------------------
  doc.sections.forEach((s, i) => {
    const n = i + 2;
    parts.push(
      `<section class="sec${s.page_break_before ? " break" : ""}">` +
        h(2, `${n}. ${inline(s.title)}`, s.id ?? null) +
        s.blocks.map((b) => renderBlock(b, h)).join("\n") +
        `</section>`,
    );
  });

  // ---- penutup -----------------------------------------------------------
  const closing = [];
  if (doc.closing_statement) {
    closing.push(`<p class="closing"><strong>Pernyataan penutup.</strong> ${inline(doc.closing_statement)}</p>`);
  }
  closing.push(
    `<p class="signoff">${esc(doc.team.name)} | ${esc(doc.contact)} | ${esc(formatDate(doc.submitted_at))}</p>`,
  );
  parts.push(`<section class="sec">${closing.join("\n")}</section>`);

  const html = `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<title>Dossier Temuan ${esc(doc.seed_domain)} (${esc(doc.submission_id)})</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<style>${CSS}</style>
</head>
<body>
${parts.join("\n")}
</body>
</html>`;

  return { html, headings, claims: claimsObj, claimsText };
}

// ---- blok ------------------------------------------------------------------

function renderBlock(b, h) {
  switch (b.type) {
    case "paragraph":
      return `<p>${inline(b.text)}</p>`;
    case "note":
      return `<p class="note">${inline(b.text)}</p>`;
    case "bullets":
      return `<ul>${b.items.map((t) => `<li>${inline(t)}</li>`).join("")}</ul>`;
    case "code": {
      const lines = b.text.split("\n").length;
      return `<pre class="code${lines <= 40 ? " keep" : ""}">${esc(b.text)}</pre>`;
    }
    case "kv":
      return kvTable(b.rows.map(([k, v]) => [esc(k), inline(v)]), "kvt");
    case "table":
      return dataTable(b);
    case "screenshot":
      return screenshot(b, h);
  }
}

function kvTable(rows, cls) {
  return `<table class="${cls}"><tbody>${rows
    .map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`)
    .join("")}</tbody></table>`;
}

function dataTable(b) {
  const mono = new Set(b.mono_columns ?? []);
  const right = new Set(b.right_columns ?? []);
  const cls = (i) => [mono.has(i) ? "mono" : "", right.has(i) ? "r" : ""].filter(Boolean).join(" ");
  const attr = (i) => (cls(i) ? ` class="${cls(i)}"` : "");
  // sel pendek (mis. "200 OK") tidak boleh patah baris
  const cell = (i, v) => {
    const c = [cls(i), v.length <= 24 && !v.includes(" | ") ? "nw" : ""].filter(Boolean).join(" ");
    return `<td${c ? ` class="${c}"` : ""}>${inline(v)}</td>`;
  };
  return `<table class="data">
<thead><tr>${b.columns.map((c, i) => `<th${attr(i)}>${esc(c)}</th>`).join("")}</tr></thead>
<tbody>${b.rows
    .map((r) => `<tr>${b.columns.map((_, i) => cell(i, r[i] ?? "")).join("")}</tr>`)
    .join("\n")}</tbody>
</table>`;
}

function screenshot(b, h) {
  const caption = b.caption.map((c) => `<span>${esc(c)}</span>`).join("");
  const title = h(4, esc(b.title), b.id ?? null);
  if (b.image) {
    return `<figure class="shot">${title}<img src="${b.image}" alt="${esc(b.title)}"><figcaption>${caption}</figcaption></figure>`;
  }
  return `<figure class="shot placeholder"><p class="ph">[ SCREENSHOT PLACEHOLDER ]</p>${title}<figcaption>${caption}</figcaption></figure>`;
}

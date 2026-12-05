/**
 * Membangun objek claims.json dari data submission + nomor halaman bukti
 * yang sudah dihitung dari hasil render (`pageOf`: id -> nomor halaman).
 */
export function buildClaimsObject(doc, scored, pageOf) {
  return {
    submission_id: doc.submission_id,
    team: doc.team.name,
    seed_domain: doc.seed_domain,
    category_claim: doc.category.code,
    found_at: doc.found_at,
    claims: scored.claims.map((c) => ({
      item_code: c.item_code,
      evidence_page: pageOf(c.evidence_ref),
      ...(c.ref_id ? { ref_id: c.ref_id } : {}),
    })),
    cluster_claim: doc.cluster_claim,
    tools_used: doc.tools_used,
    ai_used: doc.ai_used,
    contact: doc.contact,
  };
}

const q = (v) => JSON.stringify(v);

/**
 * Serialisasi dengan gaya yang sama seperti di contoh dossier:
 * satu klaim per baris, daftar string dibungkus rapi.
 */
export function formatClaimsJson(o) {
  const lines = [];
  lines.push("{");
  const scalar = (k, v) => `  ${q(k)}: ${q(v)},`;
  lines.push(scalar("submission_id", o.submission_id));
  lines.push(scalar("team", o.team));
  lines.push(scalar("seed_domain", o.seed_domain));
  lines.push(scalar("category_claim", o.category_claim));
  lines.push(scalar("found_at", o.found_at));

  lines.push('  "claims": [');
  const width = Math.max(...o.claims.map((c) => q(c.item_code).length)) + 1;
  o.claims.forEach((c, i) => {
    const comma = i < o.claims.length - 1 ? "," : "";
    const code = `${q(c.item_code)},`.padEnd(width + 1);
    const base = `{"item_code": ${code} "evidence_page": ${c.evidence_page}`;
    lines.push(
      c.ref_id
        ? `    ${base},\n     "ref_id": ${q(c.ref_id)}}${comma}`
        : `    ${base}}${comma}`,
    );
  });
  lines.push("  ],");

  lines.push(`  "cluster_claim": [`);
  lines.push(...wrapList(o.cluster_claim, 3, "    "));
  lines.push("  ],");
  lines.push(`  "tools_used": ${inlineList(o.tools_used)},`);
  lines.push(`  "ai_used": ${inlineList(o.ai_used)},`);
  lines.push(`  "contact": ${q(o.contact)}`);
  lines.push("}");
  return lines.join("\n");
}

const inlineList = (arr) => `[${arr.map(q).join(", ")}]`;

function wrapList(arr, perLine, indent) {
  const out = [];
  for (let i = 0; i < arr.length; i += perLine) {
    const chunk = arr.slice(i, i + perLine).map(q).join(", ");
    out.push(`${indent}${chunk}${i + perLine < arr.length ? "," : ""}`);
  }
  return out;
}

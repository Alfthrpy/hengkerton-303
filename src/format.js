const MONTHS = [
  "Januari", "Februari", "Maret", "April", "Mei", "Juni",
  "Juli", "Agustus", "September", "Oktober", "November", "Desember",
];

export function escapeHtml(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Escape lalu ubah `kode` menjadi <code>. Satu-satunya markup yang didukung. */
export function inline(s) {
  return escapeHtml(s).replace(/`([^`\n]+)`/g, "<code>$1</code>");
}

function zoneLabel(offsetMinutes) {
  if (offsetMinutes === 7 * 60) return "WIB";
  if (offsetMinutes === 8 * 60) return "WITA";
  if (offsetMinutes === 9 * 60) return "WIT";
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  const hh = Math.floor(abs / 60);
  const mm = abs % 60;
  return `UTC${sign}${hh}${mm ? ":" + String(mm).padStart(2, "0") : ""}`;
}

/** Offset (menit) dari string ISO, mis. "+07:00" -> 420, "Z" -> 0. */
function parseOffset(iso) {
  const m = /([+-])(\d{2}):?(\d{2})$/.exec(iso);
  if (!m) return 0;
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

/** Pecah ISO-8601 menjadi komponen waktu lokal sesuai offset yang ditulis. */
function localParts(iso) {
  const offset = parseOffset(iso);
  const d = new Date(new Date(iso).getTime() + offset * 60_000);
  return {
    day: d.getUTCDate(),
    month: MONTHS[d.getUTCMonth()],
    year: d.getUTCFullYear(),
    hh: String(d.getUTCHours()).padStart(2, "0"),
    mm: String(d.getUTCMinutes()).padStart(2, "0"),
    zone: zoneLabel(offset),
  };
}

/** "5 Desember 2026, 14:20 WIB" */
export function formatDateTime(iso) {
  const p = localParts(iso);
  return `${p.day} ${p.month} ${p.year}, ${p.hh}:${p.mm} ${p.zone}`;
}

/** "5 Desember 2026" */
export function formatDate(iso) {
  const p = localParts(iso);
  return `${p.day} ${p.month} ${p.year}`;
}

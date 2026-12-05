/**
 * Halaman unduh dossier untuk manusia (GET /ui). Statis: tidak memuat data apa pun.
 * API key diketik di peramban dan hanya disimpan di sessionStorage tab itu; semua isi tabel dibangun
 * dengan textContent (tanpa innerHTML), jadi data dossier tidak bisa menyuntikkan HTML/skrip.
 */
export const UI_HTML = `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Dossier tersimpan</title>
<style>
  body{font:15px/1.45 system-ui,sans-serif;margin:0;background:#f6f7f9;color:#1b1f24}
  main{max-width:1100px;margin:0 auto;padding:20px}
  h1{font-size:20px;margin:0 0 4px}
  .muted{color:#5b6570;font-size:13px}
  .card{background:#fff;border:1px solid #d9dde3;border-radius:8px;padding:14px;margin:14px 0}
  .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
  input{font:inherit;padding:6px 8px;border:1px solid #b9c0c9;border-radius:6px}
  input[type=password]{flex:1;min-width:240px}
  input[type=number]{width:90px}
  button{font:inherit;padding:6px 12px;border:1px solid #2b5fd9;background:#2b5fd9;color:#fff;border-radius:6px;cursor:pointer}
  button.ghost{background:#fff;color:#2b5fd9}
  button:disabled{opacity:.5;cursor:default}
  table{width:100%;border-collapse:collapse;background:#fff}
  th,td{padding:7px 8px;border-bottom:1px solid #e6e9ee;text-align:left;vertical-align:top;font-size:13.5px}
  th{background:#eef1f5;font-weight:600}
  td.r,th.r{text-align:right}
  code{font:12.5px ui-monospace,monospace}
  #err{color:#b00020;white-space:pre-wrap}
  #status.warn{color:#9a5b00}
  .acts button{margin:0 4px 4px 0;padding:3px 8px;font-size:12.5px}
</style></head><body><main>
<h1>Dossier tersimpan</h1>
<p class="muted">Daftar dan unduhan dossier yang disimpan lewat <code>POST /v1/dossiers</code>. Nomor 1 = dossier tertua.</p>

<div class="card">
  <div class="row">
    <label for="key">API key</label>
    <input id="key" type="password" autocomplete="off" placeholder="tempel API key">
    <button id="load">Muat daftar</button>
  </div>
  <p class="muted">Disimpan hanya di tab ini (hilang saat tab ditutup) dan hanya dikirim ke server ini.</p>
  <p id="status" class="muted"></p>
  <p id="err" role="alert"></p>
</div>

<div class="card">
  <div class="row">
    <label for="nth">Unduh dossier nomor</label>
    <input id="nth" type="number" min="1" value="1">
    <button id="nthPdf">PDF</button>
    <button id="nthLast" class="ghost">Terbaru</button>
  </div>
  <p class="muted">Contoh: bila ada 3 dossier, nomor 2 = yang kedua terlama. Nomor bergeser bila ada dossier yang dihapus.</p>
</div>

<table id="tbl" hidden>
  <thead><tr><th class="r">No</th><th>Submission</th><th>Tim / domain</th><th class="r">Hal.</th><th class="r">Poin</th><th>Dibuat</th><th>Kirim</th><th>Unduh</th></tr></thead>
  <tbody id="body"></tbody>
</table>

<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var key = $('key');
  key.value = sessionStorage.getItem('dossier_key') || '';

  function setErr(msg) { $('err').textContent = msg || ''; }

  async function api(path) {
    var r = await fetch(path, { headers: { authorization: 'Bearer ' + key.value.trim() } });
    if (!r.ok) {
      var m = 'HTTP ' + r.status;
      try { var j = await r.json(); m = (j.error || m) + (j.hint ? '\\n' + j.hint : ''); } catch (e) {}
      throw new Error(m);
    }
    return r;
  }

  async function download(path, fallbackName, nameFrom) {
    setErr('');
    try {
      var r = await api(path);
      var blob = await r.blob();
      var name = fallbackName;
      if (nameFrom) name = r.headers.get('x-submission-id') + '-' + r.headers.get('x-rev') + '-' + nameFrom;
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 10000);
    } catch (e) { setErr(e.message); }
  }

  function cell(tr, text, cls) {
    var td = document.createElement('td');
    if (cls) td.className = cls;
    td.textContent = text == null ? '' : String(text);
    tr.appendChild(td);
    return td;
  }

  function btn(label, onclick, ghost) {
    var b = document.createElement('button');
    b.textContent = label;
    if (ghost) b.className = 'ghost';
    b.addEventListener('click', onclick);
    return b;
  }

  function fmt(iso) {
    try { return new Date(iso).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', hour12: false }) + ' WIB'; }
    catch (e) { return iso; }
  }

  function dl(item, rev, file, label) {
    var base = '/v1/dossiers/' + encodeURIComponent(item.submission_id);
    var q = '?rev=' + encodeURIComponent(rev);
    var route = file === 'dossier.pdf' ? 'pdf' : file;
    return btn(label, function () { download(base + '/' + route + q, item.submission_id + '-' + rev + '-' + file); });
  }

  async function showRevs(item, afterRow, button) {
    if (afterRow.nextSibling && afterRow.nextSibling.dataset && afterRow.nextSibling.dataset.revs === item.submission_id) {
      afterRow.nextSibling.remove(); return;
    }
    setErr('');
    try {
      var r = await api('/v1/dossiers/' + encodeURIComponent(item.submission_id));
      var d = await r.json();
      var tr = document.createElement('tr');
      tr.dataset.revs = item.submission_id;
      var td = document.createElement('td');
      td.colSpan = 8;
      d.revisions.slice().reverse().forEach(function (rev) {
        var line = document.createElement('div');
        line.className = 'acts';
        var c = document.createElement('code');
        c.textContent = rev + '  ';
        line.appendChild(c);
        line.appendChild(dl(item, rev, 'dossier.pdf', 'PDF'));
        line.appendChild(dl(item, rev, 'claims.json', 'claims.json'));
        td.appendChild(line);
      });
      tr.appendChild(td);
      afterRow.parentNode.insertBefore(tr, afterRow.nextSibling);
    } catch (e) { setErr(e.message); }
  }

  async function load() {
    setErr('');
    sessionStorage.setItem('dossier_key', key.value.trim());
    $('load').disabled = true;
    try {
      var results = await Promise.all([api('/v1/dossiers?limit=200'), api('/v1/storage')]);
      var list = await results[0].json();
      var st = await results[1].json();
      var status = $('status');
      status.className = st.durable ? 'muted' : 'muted warn';
      status.textContent = list.total + ' dossier. Penyimpanan: ' +
        (st.durable ? 'awet (volume ter-mount)' : 'SEMENTARA, data hilang saat restart') +
        (st.warning ? ' - ' + st.warning : '');
      $('nth').max = String(Math.max(list.total, 1));
      var body = $('body');
      body.textContent = '';
      list.items.forEach(function (it) {
        var tr = document.createElement('tr');
        cell(tr, it.no, 'r');
        var tdId = cell(tr, it.submission_id);
        if (it.revisions > 1) tdId.textContent += '  (' + it.revisions + ' revisi)';
        cell(tr, (it.team || '') + ' / ' + (it.seed_domain || ''));
        cell(tr, it.pages, 'r');
        cell(tr, it.capped_points, 'r');
        cell(tr, fmt(it.created_at));
        cell(tr, it.submission && it.submission.state);
        var td = document.createElement('td');
        td.className = 'acts';
        td.appendChild(dl(it, it.rev, 'dossier.pdf', 'PDF'));
        td.appendChild(dl(it, it.rev, 'claims.json', 'claims.json'));
        td.appendChild(dl(it, it.rev, 'payload.json', 'payload.json'));
        if (it.revisions > 1) td.appendChild(btn('Revisi', function () { showRevs(it, tr); }, true));
        tr.appendChild(td);
        body.appendChild(tr);
      });
      $('tbl').hidden = list.items.length === 0;
    } catch (e) {
      setErr(e.message);
    } finally {
      $('load').disabled = false;
    }
  }

  $('load').addEventListener('click', load);
  key.addEventListener('keydown', function (e) { if (e.key === 'Enter') load(); });
  $('nthPdf').addEventListener('click', function () {
    var n = parseInt($('nth').value, 10);
    if (!(n >= 1)) { setErr('Nomor harus bilangan bulat >= 1'); return; }
    download('/v1/dossiers/by-number/' + n + '/pdf', 'dossier.pdf', 'dossier.pdf');
  });
  $('nthLast').addEventListener('click', function () {
    download('/v1/dossiers/by-number/last/pdf', 'dossier.pdf', 'dossier.pdf');
  });
  if (key.value) load();
})();
</script>
</main></body></html>`;

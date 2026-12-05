"""
Tes integrasi alur agent: GET /v1/example?kind=full -> POST /v1/validate -> POST /v1/dossier,
lalu memeriksa isi PDF hasil decode dengan pypdf.

Menjalankan:
    pip install -r tests_py/requirements.txt
    pytest tests_py -v

Secara bawaan fixture menjalankan server lokal (`node src/server.js`, butuh `npm ci` dan Chromium).
Untuk menguji server yang sudah berjalan (mis. Space produksi):
    DOSSIER_BASE_URL=https://petanihandal-timeline-detector.hf.space DOSSIER_API_KEY=... pytest tests_py -v
"""
import base64
import copy
import io
import json
import os
import re
import socket
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest
from pypdf import PdfReader

ROOT = Path(__file__).resolve().parents[1]
MAX_PDF_BYTES = 25 * 1024 * 1024


# ---- server + klien HTTP ------------------------------------------------------


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture(scope="session")
def api(tmp_path_factory):
    base = os.environ.get("DOSSIER_BASE_URL")
    key = os.environ.get("DOSSIER_API_KEY", "uji-pytest-key")
    proc = None
    if not base:
        port = _free_port()
        base = f"http://127.0.0.1:{port}"
        env = {
            **os.environ,
            "PORT": str(port),
            "HOST": "127.0.0.1",
            "API_KEY": key,
            "DATA_DIR": str(tmp_path_factory.mktemp("data")),
            "LOG_LEVEL": "warn",
        }
        proc = subprocess.Popen(["node", "src/server.js"], cwd=ROOT, env=env)
    try:
        deadline = time.time() + 30
        while True:
            try:
                urllib.request.urlopen(f"{base}/healthz", timeout=2).read()
                break
            except Exception:
                if time.time() > deadline:
                    raise RuntimeError("server tidak naik dalam 30 detik")
                time.sleep(0.3)
        yield Client(base, key)
    finally:
        if proc:
            proc.terminate()
            proc.wait(timeout=10)


class Client:
    def __init__(self, base: str, key: str):
        self.base, self.key = base.rstrip("/"), key

    def call(self, method: str, path: str, body=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(
            self.base + path,
            data=data,
            method=method,
            headers={"authorization": f"Bearer {self.key}", "content-type": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return r.status, r.read(), dict(r.headers)
        except urllib.error.HTTPError as e:
            return e.code, e.read(), dict(e.headers)

    def json(self, method: str, path: str, body=None):
        status, raw, _ = self.call(method, path, body)
        return status, json.loads(raw)


# ---- util PDF ------------------------------------------------------------------


def squash(text: str) -> str:
    """Normalisasi untuk perbandingan: buang backtick, huruf kecil, dan semua spasi/ligatur."""
    text = text.replace("`", "").replace("ﬁ", "fi").replace("ﬂ", "fl")
    return re.sub(r"\s+", "", text).lower()


def read_pages(pdf_bytes: bytes) -> list[str]:
    return [(p.extract_text() or "") for p in PdfReader(io.BytesIO(pdf_bytes)).pages]


def evidence_titles(payload: dict) -> dict[str, str]:
    """evidence_ref -> teks heading yang harus tampil di halaman bukti (section bernomor mulai 2)."""
    out = {}
    for i, sec in enumerate(payload["sections"]):
        if sec.get("id"):
            out[sec["id"]] = f"{i + 2}. {sec['title']}"
        for b in sec["blocks"]:
            if b["type"] == "screenshot" and b.get("id"):
                out[b["id"]] = b["title"]
    return out


def render(api: Client, payload: dict) -> tuple[dict, bytes, list[str]]:
    status, body = api.json("POST", "/v1/dossier", payload)
    assert status == 200, body
    pdf = base64.b64decode(body["pdf_base64"])
    return body, pdf, read_pages(pdf)


def assert_evidence_pages_match(payload: dict, body: dict, pages: list[str]) -> None:
    titles = evidence_titles(payload)
    # claims berurutan sama dengan payload.claims
    for src, out in zip(payload["claims"], body["claims"]["claims"]):
        assert src["item_code"] == out["item_code"]
        page = out["evidence_page"]
        assert isinstance(page, int) and 1 <= page <= len(pages), out
        expected = squash(titles[src["evidence_ref"]])
        assert expected in squash(pages[page - 1]), (
            f"{out['item_code']}: judul bukti '{titles[src['evidence_ref']]}' tidak ada di halaman {page}"
        )


# ---- alur utama ---------------------------------------------------------------


def test_example_validate_render_dan_isi_pdf(api: Client):
    # 1. contoh lengkap
    status, payload = api.json("GET", "/v1/example?kind=full")
    assert status == 200 and payload["claims"] and payload["sections"]

    # 2. validasi (dry-run, tanpa render)
    status, v = api.json("POST", "/v1/validate", payload)
    assert status == 200 and v["valid"] is True, v
    assert v["warnings"] == [], "contoh resmi tidak boleh menghasilkan peringatan katalog"
    assert 0 < v["capped_points"] <= v["cap_per_cluster"]
    assert v["total_points"] == sum(c["effective_points"] for c in v["claims"])

    # 3. render atomik
    body, pdf, pages = render(api, payload)

    # ukuran
    assert len(pdf) <= MAX_PDF_BYTES
    assert body["pdf_bytes"] == len(pdf)
    assert pdf.startswith(b"%PDF-")
    assert body["pages"] == len(pages) >= 2

    # text layer terbaca di setiap halaman (bukan gambar full-page)
    for n, text in enumerate(pages, 1):
        assert len(text.strip()) > 80, f"halaman {n} tanpa text layer"
    assert "Dossier Temuan" in pages[0]
    assert squash(payload["seed_domain"]) in squash(pages[0])
    assert payload["submission_id"] in pages[0]
    full = "\n".join(pages)
    assert "Metode" in full and squash(payload["ai_used"][0]) in squash(full)

    # claims.json: format datar sesuai skema target
    c = body["claims"]
    assert c["team"] == payload["team"]["name"] and isinstance(c["team"], str)
    assert c["category_claim"] == payload["category"]["code"] and isinstance(c["category_claim"], str)
    assert "category" not in c
    assert isinstance(c["ai_used"], list) and len(c["ai_used"]) >= 1
    for claim in c["claims"]:
        assert set(claim) <= {"item_code", "evidence_page", "ref_id"}, claim
        assert set(claim) >= {"item_code", "evidence_page"}
    src_ref = {x["item_code"]: x.get("ref_id") for x in payload["claims"]}
    for claim in c["claims"]:
        assert claim.get("ref_id") == src_ref[claim["item_code"]]

    # blok claims.json di dalam PDF memuat pasangan item_code/evidence_page yang sama
    flat = re.sub(r"\s+", "", full)
    for claim in c["claims"]:
        needle = f'"item_code":"{claim["item_code"]}","evidence_page":{claim["evidence_page"]}'
        assert needle in flat, f"blok claims.json di PDF tidak memuat {needle}"

    # teks di setiap evidence_page cocok dengan klaimnya
    assert_evidence_pages_match(payload, body, pages)

    # /v1/claims.json konsisten dengan /v1/dossier
    status, raw, _ = api.call("POST", "/v1/claims.json", payload)
    assert status == 200 and json.loads(raw) == c


def test_evidence_page_ikut_bergeser_saat_konten_memanjang(api: Client):
    _, payload = api.json("GET", "/v1/example?kind=full")
    base_body, _, base_pages = render(api, payload)

    longer = copy.deepcopy(payload)
    filler = "\n".join(f"baris pengisi {i:03d} untuk memanjangkan dokumen" for i in range(160))
    longer["sections"].insert(0, {"title": "Lampiran pengisi", "blocks": [{"type": "code", "text": filler}]})
    # nomor bagian bergeser +1, jadi evidence_ref harus tetap menunjuk id yang sama
    body, _, pages = render(api, longer)

    assert len(pages) > len(base_pages)
    old = {c["item_code"]: c["evidence_page"] for c in base_body["claims"]["claims"]}
    new = {c["item_code"]: c["evidence_page"] for c in body["claims"]["claims"]}
    assert any(new[k] > old[k] for k in old), "tidak ada evidence_page yang bergeser"
    assert all(new[k] >= old[k] for k in old)
    assert_evidence_pages_match(longer, body, pages)


# ---- validasi ketat -------------------------------------------------------------


@pytest.mark.parametrize(
    "field,mutate",
    [
        ("seed_domain", lambda d: d.update(seed_domain="http://contoh-slot123.xyz")),
        ("seed_domain", lambda d: d.update(seed_domain="www.contoh-slot123.xyz")),
        ("seed_domain", lambda d: d.update(seed_domain="contoh-slot123.xyz/path")),
        ("seed_domain", lambda d: d.update(seed_domain="contoh-slot123.xyz:8080")),
        ("seed_domain", lambda d: d.update(seed_domain="Contoh-Slot123.xyz")),
        ("category.code", lambda d: d["category"].update(code="judi")),
        ("found_at", lambda d: d.update(found_at="2026-12-01T10:00:00+07:00")),  # >24 jam sebelum submit
        ("ai_used", lambda d: d.update(ai_used=[])),
    ],
)
def test_validate_menolak_input_longgar(api: Client, field, mutate):
    _, payload = api.json("GET", "/v1/example?kind=minimal")
    mutate(payload)
    status, body = api.json("POST", "/v1/validate", payload)
    assert status == 400, body
    assert body["code"] == "invalid_payload"
    assert any(i["path"] == field or i["path"].startswith(field) for i in body["issues"]), body["issues"]


def test_item_code_asing_menghasilkan_peringatan(api: Client):
    _, payload = api.json("GET", "/v1/example?kind=minimal")
    payload["claims"].append({"item_code": "KODE_ASING", "basis": "uji", "points": 2, "evidence_ref": payload["claims"][0]["evidence_ref"]})
    status, v = api.json("POST", "/v1/validate", payload)
    assert status == 200 and [w["code"] for w in v["warnings"]] == ["unknown_item_code"]
    payload["scoring"] = {"strict_catalog": True}
    status, body = api.json("POST", "/v1/validate", payload)
    assert status == 422 and body["code"] == "unknown_item_code"


def test_aturan_skor_act_dan_juri(api: Client):
    _, payload = api.json("GET", "/v1/example?kind=minimal")
    ref = payload["claims"][0]["evidence_ref"]
    payload["claims"] = [
        {"item_code": "ACT_TICKET", "basis": "a", "evidence_ref": ref},      # 3, kalah dari ACT_ACK 4
        {"item_code": "ACT_ACK", "basis": "b", "points": 4, "evidence_ref": ref},
        {"item_code": "ACT_AD", "basis": "c", "points": 3, "evidence_ref": ref},  # JURI tanpa AUTO -> 0
    ]
    status, v = api.json("POST", "/v1/validate", payload)
    assert status == 200, v
    eff = {c["item_code"]: c["effective_points"] for c in v["claims"]}
    assert eff == {"ACT_TICKET": 0, "ACT_ACK": 4, "ACT_AD": 0}
    assert v["total_points"] == 4 and v["declared_points"] == 10


def test_katalog_resmi_40_kode(api: Client):
    status, body = api.json("GET", "/v1/item-codes")
    assert status == 200 and len(body["items"]) == 40
    classes = [i["class"] for i in body["items"]]
    assert (classes.count("AUTO"), classes.count("SEMI"), classes.count("JURI")) == (23, 14, 3)
    by = {i["item_code"]: i for i in body["items"]}
    assert by["PAY_DOSSIER"]["points"] == 4 and by["ACT_FULL"]["points"] == 5 and by["ACT_FULL"]["class"] == "JURI"
    # kode resmi tanpa 'points' tidak menghasilkan peringatan
    _, payload = api.json("GET", "/v1/example?kind=minimal")
    ref = payload["claims"][0]["evidence_ref"]
    payload["claims"] = [{"item_code": c, "basis": "uji", "evidence_ref": ref} for c in ("EVID_BASIC", "PAY_DOSSIER", "ACT_NXDOMAIN")]
    status, v = api.json("POST", "/v1/validate", payload)
    assert status == 200 and v["warnings"] == []
    assert [c["effective_points"] for c in v["claims"]] == [1, 4, 5] and v["total_points"] == 10


# ---- domain, klaster, kuota (aman untuk server live: hanya endpoint stateless dan preview) ----------


def _sig(cls, value):
    return {"signal_class": cls, "value": value}


def test_normalisasi_domain_dan_validasi_klaster(api: Client):
    status, n = api.json("POST", "/v1/domains/normalize", {"domains": ["HTTPS://WWW.Slot123.XYZ:8443/a?x=1", "m.slot123.xyz", "rtp.slot123.xyz", "localhost"]})
    assert status == 200
    assert n["unique_etld_plus_one"] == ["slot123.xyz"]
    assert n["results"][0] == {"input": "HTTPS://WWW.Slot123.XYZ:8443/a?x=1", "normalized_host": "slot123.xyz", "etld_plus_one": "slot123.xyz", "is_subdomain": False}
    assert n["rejected"][0]["code"] == "no_registered_domain"

    status, weak = api.json("POST", "/v1/clusters/validate", {"domains": ["a.com", "b.com", "c.com"], "signals": [_sig("ns_pair", "x"), _sig("shared_ip", "1.1.1.1")]})
    assert status == 200 and weak["valid"] is False and weak["errors"][0]["code"] == "weak_signals_only"

    strong = [_sig("favicon_hash", "abc"), _sig("tracker_id", "G-ABCDEF12")]
    status, ok = api.json("POST", "/v1/clusters/validate", {"domains": ["a.com", "m.a.com", "b.com", "c.com"], "signals": strong})
    assert ok["recommended_item_codes"] == ["KLASTER_SIG1", "KLASTER_SIG2", "KLASTER_3"]

    status, bad = api.json("POST", "/v1/clusters/validate", {"domains": ["a.com"], "signals": [_sig("warna", "merah")]})
    assert status == 400 and bad["issues"][0]["path"] == "signals.0.signal_class"


def test_track_preview_tidak_mengubah_state_dan_openapi_memuat_endpoint(api: Client):
    _, before = api.json("GET", "/v1/clusters/state")
    body = {
        "seed_domain": "preview-saja.example",
        "cluster_id": "CL-PREVIEW-PYTEST",
        "domains": ["a.com", "b.com", "c.com"],
        "signals": [_sig("favicon_hash", "abc"), _sig("tracker_id", "G-ABCDEF12")],
        "claims": [{"item_code": c} for c in ("PAY_BANK", "PAY_QRIS", "PAY_VA", "ADS_NETWORK", "ADS_REDIRECT", "DEEP_ENV", "EVID_BASIC")],
    }
    status, pv = api.json("POST", "/v1/clusters/track", body)  # commit tidak diisi = preview
    assert status == 200 and pv["committed"] is False
    assert pv["score"]["raw_points"] == 22 and pv["score"]["capped_points"] == 20 and pv["score"]["cap_applied"]
    assert any(w["code"] == "cap_exceeded" for w in pv["warnings"])
    _, after = api.json("GET", "/v1/clusters/state")
    assert after["cluster_count"] == before["cluster_count"] and after["submission_count"] == before["submission_count"]

    status, spec = api.json("GET", "/openapi.json")
    assert status == 200
    for path in ("/v1/clusters/signal-classes", "/v1/domains/normalize", "/v1/clusters/validate", "/v1/clusters/track", "/v1/clusters/state", "/v1/clusters/{cluster_id}/export"):
        assert path in spec["paths"], path

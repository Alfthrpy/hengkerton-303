import io
import json

import pytest

from cluster_validator import (
    CLUSTER_ITEM_POINTS,
    WEAK_SIGNALS,
    ClusterNotFoundError,
    ClusterValidatorError,
    DomainError,
    ScoreCapTracker,
    dedupe_domains,
    dedupe_domains_detailed,
    normalize_domain,
    validate_cluster,
)
from cluster_validator.cli import main


def sig(cls, value):
    return {"signal_class": cls, "value": value}


STRONG_2 = [sig("favicon_hash", "abc123"), sig("tracker_id", "G-ABCDEF12")]  # 2 kelas independen


# ---- 1. normalisasi domain ---------------------------------------------------------


@pytest.mark.parametrize(
    "raw",
    [
        "HTTPS://WWW.Slot123.XYZ:8443/path/ke/halaman?x=1&y=2#frag",
        "http://www.slot123.xyz",
        "SLOT123.XYZ",
        "  Slot123.xyz:80/  ",
        "//www.slot123.xyz/path",
        "https://user:pass@WWW.SLOT123.XYZ:8443/a?b=c",
        "slot123.xyz.",
    ],
)
def test_url_kotor_port_dan_huruf_kapital_dinormalisasi(raw):
    assert normalize_domain(raw) == {"normalized_host": "slot123.xyz", "etld_plus_one": "slot123.xyz", "is_subdomain": False}


def test_subdomain_tetap_dipertahankan_dan_ditandai():
    n = normalize_domain("https://M.Slot123.XYZ:8080/x")
    assert n == {"normalized_host": "m.slot123.xyz", "etld_plus_one": "slot123.xyz", "is_subdomain": True}
    assert normalize_domain("https://www.rtp.slot123.xyz/") == {
        "normalized_host": "rtp.slot123.xyz",
        "etld_plus_one": "slot123.xyz",
        "is_subdomain": True,
    }


def test_etld_multi_label_dan_www_yang_bukan_awalan():
    assert normalize_domain("a.b.example.co.uk")["etld_plus_one"] == "example.co.uk"
    assert normalize_domain("situs.com.au")["etld_plus_one"] == "situs.com.au"
    # `www.com` adalah domain terdaftar, bukan "www." + "com"
    assert normalize_domain("www.com") == {"normalized_host": "www.com", "etld_plus_one": "www.com", "is_subdomain": False}


def test_suffix_privat_dihitung_per_pengguna_bukan_digabung():
    a, b = normalize_domain("a.blogspot.com"), normalize_domain("b.blogspot.com")
    assert a["etld_plus_one"] == "a.blogspot.com" and b["etld_plus_one"] == "b.blogspot.com"
    assert normalize_domain("a.blogspot.com", include_private=False)["etld_plus_one"] == "blogspot.com"


def test_tld_di_luar_psl_memakai_aturan_implisit_label_terakhir():
    # .example/.test/.local tidak ada di PSL; aturan implisit "*" -> eTLD+1 = dua label terakhir
    assert normalize_domain("https://WWW.Contoh.example:8080/x") == {"normalized_host": "contoh.example", "etld_plus_one": "contoh.example", "is_subdomain": False}
    assert normalize_domain("a.b.situs.test")["etld_plus_one"] == "situs.test"
    with pytest.raises(DomainError):
        normalize_domain("1.2.3.999")  # TLD numerik bukan domain


def test_idn_dikonversi_ke_punycode():
    assert normalize_domain("https://Bücher.com/x")["normalized_host"] == "xn--bcher-kva.com"


@pytest.mark.parametrize(
    "raw,code",
    [
        ("", "invalid_domain"),
        ("   ", "invalid_domain"),
        ("http://", "invalid_domain"),
        ("localhost", "no_registered_domain"),
        ("co.uk", "no_registered_domain"),
        ("http://192.168.1.10:8080/x", "ip_address"),
        ("http://[::1]:8080/", "ip_address"),
        ("a b.com", "invalid_domain"),
        ("under_score.com", "invalid_domain"),
        ("-bad.com", "invalid_domain"),
    ],
)
def test_input_tidak_valid_ditolak_dengan_kode(raw, code):
    with pytest.raises(DomainError) as e:
        normalize_domain(raw)
    assert e.value.code == code


def test_input_bukan_string_ditolak():
    with pytest.raises(DomainError):
        normalize_domain(None)  # type: ignore[arg-type]


def test_subdomain_digabung_ke_etld_plus_one():
    domains = ["https://m.slot123.xyz/a", "RTP.SLOT123.XYZ:443", "slot123.xyz", "www.slot123.xyz", "http://hoki88.com", "cdn.hoki88.com"]
    assert dedupe_domains(domains) == ["slot123.xyz", "hoki88.com"]
    d = dedupe_domains_detailed(domains)
    assert d["groups"] == {"slot123.xyz": ["m.slot123.xyz", "rtp.slot123.xyz", "slot123.xyz"], "hoki88.com": ["hoki88.com", "cdn.hoki88.com"]}
    assert d["rejected"] == []


def test_dedupe_melewati_input_tidak_valid_kecuali_strict():
    domains = ["slot123.xyz", "localhost", "http://1.2.3.4", "slot123.xyz"]
    assert dedupe_domains(domains) == ["slot123.xyz"]
    assert [r["code"] for r in dedupe_domains_detailed(domains)["rejected"]] == ["no_registered_domain", "ip_address"]
    with pytest.raises(DomainError):
        dedupe_domains(domains, strict=True)


# ---- 2. validasi klaster ---------------------------------------------------------------


def test_klaster_hanya_ns_pair_dan_shared_ip_ditolak():
    r = validate_cluster(
        ["a.com", "b.com", "c.com", "d.com"],
        [sig("ns_pair", "ns1.x.com|ns2.x.com"), sig("shared_ip", "203.0.113.7")],
    )
    assert r["valid"] is False and r["status"] == "INVALID"
    assert [e["code"] for e in r["errors"]] == ["weak_signals_only"]
    assert "tidak boleh berdiri sendiri" in r["errors"][0]["message"]
    assert r["recommended_item_codes"] == []
    assert r["independent_class_count"] == 0 and r["weak_signal_count"] == 2


def test_ketiga_sinyal_lemah_saja_tetap_invalid():
    r = validate_cluster(["a.com", "b.com"], [sig(c, "v") for c in sorted(WEAK_SIGNALS)])
    assert r["status"] == "INVALID" and r["errors"][0]["code"] == "weak_signals_only"


def test_tanpa_sinyal_atau_tanpa_domain_invalid():
    assert validate_cluster(["a.com"], [])["errors"][0]["code"] == "no_signals"
    assert validate_cluster([], [sig("favicon_hash", "x")])["errors"][0]["code"] == "no_domains"
    assert validate_cluster(["localhost"], [sig("favicon_hash", "x")])["errors"][0]["code"] == "no_domains"


def test_satu_sinyal_independen_memberi_sig1_saja():
    r = validate_cluster(["a.com", "b.com"], [sig("favicon_hash", "h1")])
    assert r["valid"] is True
    assert r["recommended_item_codes"] == ["KLASTER_SIG1"]
    assert r["cross_class_valid"] is False


def test_dua_sinyal_satu_kelas_tidak_lintas_kelas():
    r = validate_cluster(["a.com", "b.com", "c.com"], [sig("favicon_hash", "h1"), sig("favicon_hash", "h2")])
    assert r["independent_signal_count"] == 2 and r["independent_class_count"] == 1
    assert r["recommended_item_codes"] == ["KLASTER_SIG1"]  # KLASTER_3 butuh >= 2 kelas


def test_dua_kelas_independen_memberi_sig2_dan_3_domain_memberi_klaster_3():
    r = validate_cluster(["a.com", "b.com"], STRONG_2)
    assert r["recommended_item_codes"] == ["KLASTER_SIG1", "KLASTER_SIG2"] and r["cross_class_valid"]
    r3 = validate_cluster(["a.com", "b.com", "c.com"], STRONG_2)
    assert r3["recommended_item_codes"] == ["KLASTER_SIG1", "KLASTER_SIG2", "KLASTER_3"]
    assert r3["highest_item_code"] == "KLASTER_3" and r3["points_by_code"]["KLASTER_3"] == 3


def test_domain_dihitung_per_etld_plus_one_bukan_per_host():
    # 3 host tapi hanya 1 eTLD+1 -> bukan KLASTER_3
    r = validate_cluster(["a.slot123.xyz", "b.slot123.xyz", "slot123.xyz"], STRONG_2)
    assert r["unique_domain_count"] == 1
    assert "KLASTER_3" not in r["recommended_item_codes"]


def test_klaster_10_butuh_10_domain_unik_dan_dua_kelas():
    ten = [f"situs{i}.com" for i in range(10)]
    r = validate_cluster(ten, STRONG_2)
    assert r["recommended_item_codes"] == ["KLASTER_SIG1", "KLASTER_SIG2", "KLASTER_3", "KLASTER_10"]
    assert validate_cluster(ten[:9], STRONG_2)["recommended_item_codes"][-1] == "KLASTER_3"
    # 10 domain tetapi hanya satu kelas independen -> tidak ada KLASTER_3 / 10
    one_class = validate_cluster(ten, [sig("tls_san", "x"), sig("tls_san", "y")])
    assert one_class["recommended_item_codes"] == ["KLASTER_SIG1"]


def test_sinyal_lemah_tidak_dihitung_sebagai_kelas_independen():
    r = validate_cluster(["a.com", "b.com", "c.com"], [sig("favicon_hash", "h"), sig("asn", "AS1234"), sig("shared_ip", "1.1.1.1")])
    assert r["valid"] and r["independent_class_count"] == 1 and r["weak_signal_count"] == 2
    assert r["recommended_item_codes"] == ["KLASTER_SIG1"]
    assert any(w["code"] == "weak_signals_not_counted" for w in r["warnings"])


def test_sinyal_ganda_dihitung_sekali_dan_sinyal_tak_dikenal_diabaikan():
    r = validate_cluster(
        ["a.com", "b.com"],
        [sig("favicon_hash", "ABC"), sig("favicon_hash", " abc "), sig("warna", "merah"), sig("tls_san", ""), "bukan-objek"],
    )
    assert r["independent_signal_count"] == 1
    codes = [w["code"] for w in r["warnings"]]
    assert codes.count("signal_duplicate") == 1 and codes.count("signal_ignored") == 3


def test_format_tracker_id_tidak_dikenal_diberi_peringatan():
    ok = validate_cluster(["a.com"], [sig("tracker_id", v) for v in ("G-ABCDEF12", "GTM-ABCD12", "ca-pub-1234567890123456", "123456789012345")])
    assert not [w for w in ok["warnings"] if w["code"] == "tracker_id_format"]
    bad = validate_cluster(["a.com"], [sig("tracker_id", "xyz")])
    assert bad["valid"] and [w["code"] for w in bad["warnings"]] == ["tracker_id_format"]


def test_poin_kode_klaster_sesuai_spesifikasi():
    assert CLUSTER_ITEM_POINTS == {"KLASTER_SIG1": 1, "KLASTER_SIG2": 2, "KLASTER_3": 3, "KLASTER_10": 3}


# ---- 3. ScoreCapTracker ----------------------------------------------------------------------


def claims(*pairs):
    return [{"item_code": c, "points": p} for c, p in pairs]


def test_cap_klaster_20_poin_dipotong_dengan_peringatan():
    t = ScoreCapTracker()
    out = t.record("seed.com", "CL-1", claims=claims(("PAY_BANK", 4), ("PAY_QRIS", 4), ("PAY_VA", 4), ("ADS_NETWORK", 3), ("ADS_REDIRECT", 3), ("DEEP_ENV", 3), ("EVID_BASIC", 1), ("KLASTER_3", 3)), domains=["a.com"], signals=STRONG_2)
    s = out["score"]
    assert (s["raw_points"], s["capped_points"], s["effective_points"]) == (25, 20, 20.0)
    assert s["cap_applied"] and s["truncated_points"] == 5
    assert "cap_exceeded" in [w["code"] for w in out["warnings"]]
    # tepat 20 -> tidak ada peringatan
    t2 = ScoreCapTracker()
    ok = t2.record("seed.com", "CL-1", claims=claims(("PAY_BANK", 20)), domains=["a.com"], signals=STRONG_2)
    assert ok["score"]["capped_points"] == 20 and not ok["score"]["cap_applied"]
    assert "cap_exceeded" not in [w["code"] for w in ok["warnings"]]


def test_empat_klaster_pertama_1x_klaster_kelima_dst_05x():
    t = ScoreCapTracker()
    mults = []
    for i in range(1, 7):
        out = t.record("seed.com", f"CL-{i}", claims=claims(("PAY_BANK", 4)), domains=["a.com"], signals=STRONG_2)
        mults.append(out["score"]["cluster_multiplier"])
        if i == 5:
            assert out["score"]["effective_points"] == 2.0  # 4 x 0.5
            assert "cluster_multiplier_reduced" in [w["code"] for w in out["warnings"]]
    assert mults == [1.0, 1.0, 1.0, 1.0, 0.5, 0.5]
    # mendaftar ulang klaster yang sama tidak menggeser urutan
    again = t.record("seed.com", "CL-2", claims=claims(("PAY_BANK", 4)), domains=["a.com"], signals=STRONG_2)
    assert again["cluster"]["ordinal"] == 2 and again["cluster"]["multiplier"] == 1.0 and not again["cluster"]["is_new"]


def test_enam_puluh_submission_pertama_1x_ke_61_05x():
    t = ScoreCapTracker()
    for i in range(1, 61):
        r = t.register_submission(f"situs{i}.com")
        assert r["ordinal"] == i and r["multiplier"] == 1.0
    r61 = t.register_submission("situs61.com")
    assert r61["ordinal"] == 61 and r61["multiplier"] == 0.5
    out = t.record("situs61.com", "CL-1", claims=claims(("PAY_BANK", 4)), domains=["a.com"], signals=STRONG_2)
    assert out["score"]["submission_multiplier"] == 0.5 and out["score"]["effective_points"] == 2.0
    assert "submission_multiplier_reduced" in [w["code"] for w in out["warnings"]]


def test_submission_unik_per_seed_domain_ternormalisasi():
    t = ScoreCapTracker()
    a = t.register_submission("HTTPS://WWW.Seed.com:8080/x")
    b = t.register_submission("seed.com")
    assert a["ordinal"] == b["ordinal"] == 1 and a["is_new"] and not b["is_new"]
    assert t.summary()["submission_count"] == 1


def test_pengali_digabung_kalikan_cap_lalu_pengali():
    t = ScoreCapTracker(full_multiplier_clusters=0, full_multiplier_submissions=0)  # semua 0.5x
    out = t.record("seed.com", "CL-1", claims=claims(("PAY_BANK", 30)), domains=["a.com"], signals=STRONG_2)
    assert out["score"]["combined_multiplier"] == 0.25
    assert out["score"]["effective_points"] == 20 * 0.25


def test_preview_tidak_mengubah_state_dan_menunjukkan_urutan_berikutnya():
    t = ScoreCapTracker()
    for i in range(4):
        t.record("seed.com", f"CL-{i}", claims=claims(("PAY_BANK", 4)), domains=["a.com"], signals=STRONG_2)
    p = t.preview("baru.com", "CL-X", claims=claims(("PAY_BANK", 4)), domains=["a.com"], signals=STRONG_2)
    assert p["cluster"]["ordinal"] == 5 and p["score"]["cluster_multiplier"] == 0.5
    assert t.summary()["cluster_count"] == 4 and t.summary()["submission_count"] == 1


def test_klaim_klaster_tak_didukung_diberi_peringatan():
    t = ScoreCapTracker()
    out = t.record("seed.com", "CL-1", claims=claims(("KLASTER_10", 3), ("KLASTER_SIG2", 2), ("PAY_BANK", 4)), domains=["a.com", "b.com"], signals=STRONG_2)
    assert out["cluster_claims_unsupported"] == ["KLASTER_10"]
    assert "cluster_claim_unsupported" in [w["code"] for w in out["warnings"]]


def test_klaim_tidak_valid_dan_klaster_tak_terdaftar():
    t = ScoreCapTracker()
    t.register_cluster("CL-1")
    for bad in ([{"item_code": "pay bank", "points": 1}], [{"item_code": "PAY_BANK", "points": -1}], [{"item_code": "PAY_BANK", "points": 1.5}], ["x"]):
        with pytest.raises(ClusterValidatorError) as e:
            t.set_claims("CL-1", bad)
        assert e.value.code == "invalid_claim"
    with pytest.raises(ClusterNotFoundError):
        t.score_cluster("CL-404")
    with pytest.raises(ClusterValidatorError):
        t.register_cluster("id dengan spasi")
    w = t.set_claims("CL-1", claims(("PAY_BANK", 4), ("PAY_BANK", 9)))
    assert w[0]["code"] == "duplicate_item_code" and t.score_cluster("CL-1")["raw_points"] == 4


def test_state_ekspor_impor_json(tmp_path):
    t = ScoreCapTracker()
    t.record("seed.com", "CL-1", claims=claims(("PAY_BANK", 4)), domains=["a.com", "m.a.com"], signals=STRONG_2)
    t.record("seed2.com", "CL-2", claims=claims(("PAY_QRIS", 4)), domains=["b.com"], signals=STRONG_2)
    path = tmp_path / "state.json"
    t.save(path)
    assert json.loads(path.read_text())["version"] == 1
    again = ScoreCapTracker.load(path)
    assert again.to_dict() == t.to_dict() and again.summary() == t.summary()
    assert again.register_submission("seed2.com")["ordinal"] == 2
    assert ScoreCapTracker.load(tmp_path / "belum-ada.json").summary()["cluster_count"] == 0
    path.write_text("{rusak")
    with pytest.raises(ClusterValidatorError) as e:
        ScoreCapTracker.load(path)
    assert e.value.code == "state_corrupt"  # kuota tidak di-reset diam-diam


def test_export_cluster_payload_siap_gabung_claims_json():
    t = ScoreCapTracker()
    t.record("HTTPS://WWW.Seed.COM/x", "CL-1", claims=(), domains=["https://m.slot123.xyz", "RTP.slot123.xyz", "slot123.xyz", "hoki88.com", "localhost"], signals=STRONG_2)
    p = t.export_cluster_payload("seed.com", "CL-1")
    assert p["seed_domain"] == "seed.com"
    assert p["cluster_claim"] == ["slot123.xyz", "hoki88.com"]
    assert p["item_codes"] == ["KLASTER_SIG1", "KLASTER_SIG2"]
    assert p["valid"] is True
    with pytest.raises(ClusterNotFoundError):
        t.export_cluster_payload("seed.com", "CL-404")


def test_export_klaster_invalid_tidak_memberi_item_code():
    t = ScoreCapTracker()
    t.record("seed.com", "CL-1", claims=(), domains=["a.com", "b.com", "c.com"], signals=[sig("ns_pair", "x"), sig("shared_ip", "1.1.1.1")])
    p = t.export_cluster_payload("seed.com", "CL-1")
    assert p["valid"] is False and p["item_codes"] == [] and p["errors"][0]["code"] == "weak_signals_only"


# ---- 4. CLI ----------------------------------------------------------------------------------------


def cli(argv, payload=None):
    out = io.StringIO()
    code = main(argv, stdin=io.StringIO(json.dumps(payload) if payload is not None else ""), stdout=out)
    return code, json.loads(out.getvalue())


def test_cli_normalize_validate_catalog():
    code, out = cli(["normalize"], {"domains": ["HTTPS://M.Slot123.XYZ:8443/a", "localhost"]})
    assert code == 0 and out["unique_etld_plus_one"] == ["slot123.xyz"] and out["rejected"][0]["input"] == "localhost"
    code, out = cli(["validate"], {"domains": ["a.com"], "signals": [sig("asn", "AS1")]})
    assert code == 0 and out["valid"] is False  # klaster INVALID tetap exit 0 (hasil ada di JSON)
    code, out = cli(["catalog"])
    assert code == 0 and "ns_pair" in out["weak_signals"] and len(out["item_codes"]) == 4


def test_cli_track_preview_commit_export_state(tmp_path):
    state = str(tmp_path / "state.json")
    payload = {"seed_domain": "https://WWW.Seed.com", "cluster_id": "CL-1", "domains": ["a.com", "b.com", "c.com"], "signals": STRONG_2, "claims": claims(("KLASTER_3", 3), ("PAY_BANK", 4))}
    code, pv = cli(["track", "--state", state], payload)
    assert code == 0 and pv["committed"] is False and not (tmp_path / "state.json").exists()
    code, cm = cli(["track", "--state", state, "--commit"], payload)
    assert code == 0 and cm["committed"] is True and cm["score"]["effective_points"] == 7.0 and cm["state"]["cluster_count"] == 1
    code, ex = cli(["export", "--state", state], {"seed_domain": "seed.com", "cluster_id": "CL-1"})
    assert code == 0 and ex["item_codes"] == ["KLASTER_SIG1", "KLASTER_SIG2", "KLASTER_3"] and ex["cluster_claim"] == ["a.com", "b.com", "c.com"]
    code, st = cli(["state", "--state", state])
    assert code == 0 and st["next_cluster_ordinal"] == 2 and st["submission_count"] == 1


def test_cli_error_terstruktur_dan_exit_code_2(tmp_path):
    code, out = cli(["validate"], {"domains": "bukan-list", "signals": []})
    assert code == 2 and out["error"]["code"] == "invalid_input" and out["error"]["field"] == "domains"
    out_io = io.StringIO()
    assert main(["validate"], stdin=io.StringIO("{rusak"), stdout=out_io) == 2
    assert json.loads(out_io.getvalue())["error"]["code"] == "invalid_json"
    code, out = cli(["track"], {})
    assert code == 2 and out["error"]["code"] == "usage"  # --state wajib
    code, out = cli(["export", "--state", str(tmp_path / "s.json")], {"seed_domain": "a.com", "cluster_id": "CL-404"})
    assert code == 2 and out["error"]["code"] == "cluster_not_found"
    code, out = cli(["tidak-ada"])
    assert code == 2 and out["error"]["code"] == "usage"

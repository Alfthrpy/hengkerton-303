"""Sinyal klaster dan validator `validate_cluster`."""
from __future__ import annotations

import re

from .domains import dedupe_domains_detailed

# Sinyal independen / kuat
FAVICON_HASH = "favicon_hash"
TRACKER_ID = "tracker_id"
TLS_SAN = "tls_san"
APK_CERT = "apk_cert"
NAMING_PATTERN = "naming_pattern"
INDEPENDENT_SIGNALS = frozenset({FAVICON_HASH, TRACKER_ID, TLS_SAN, APK_CERT, NAMING_PATTERN})

# Sinyal lemah: tidak boleh berdiri sendiri dan tidak dihitung sebagai kelas independen
WEAK_SIGNALS = frozenset({"ns_pair", "shared_ip", "asn"})

ALL_SIGNALS = INDEPENDENT_SIGNALS | WEAK_SIGNALS

# item_code klaster -> poin (sama dengan katalog resmi; dites agar tidak melenceng dari katalog layanan)
CLUSTER_ITEM_POINTS = {"KLASTER_SIG1": 1, "KLASTER_SIG2": 2, "KLASTER_3": 3, "KLASTER_10": 3}

MIN_DOMAINS_KLASTER_3 = 3
MIN_DOMAINS_KLASTER_10 = 10
MIN_INDEPENDENT_CLASSES = 2

# Format ID pelacak yang dikenal. Di luar ini hanya diberi peringatan, bukan ditolak.
_TRACKER_FORMATS = (
    re.compile(r"^G-[A-Z0-9]{6,}$"),
    re.compile(r"^GTM-[A-Z0-9]{4,}$"),
    re.compile(r"^UA-\d+-\d+$"),
    re.compile(r"^AW-\d+$"),
    re.compile(r"^ca-pub-\d{10,}$"),
    re.compile(r"^\d{15,16}$"),  # Meta/Facebook Pixel
)


def signal_catalog() -> dict:
    """Katalog sinyal untuk agent/dokumentasi."""
    return {
        "independent_signals": sorted(INDEPENDENT_SIGNALS),
        "weak_signals": sorted(WEAK_SIGNALS),
        "item_codes": [
            {"item_code": "KLASTER_SIG1", "points": 1, "rule": "minimal 1 sinyal independen"},
            {"item_code": "KLASTER_SIG2", "points": 2, "rule": "minimal 2 sinyal dari minimal 2 kelas independen berbeda"},
            {"item_code": "KLASTER_3", "points": 3, "rule": "minimal 3 domain unik (eTLD+1) dan minimal 2 kelas independen"},
            {"item_code": "KLASTER_10", "points": 3, "rule": "minimal 10 domain unik (eTLD+1) dan minimal 2 kelas independen"},
        ],
        "hard_rule": "Jika seluruh sinyal hanya dari sinyal lemah (ns_pair, shared_ip, asn), klaster INVALID.",
        "tracker_id_formats": ["G-XXXXXXX", "GTM-XXXX", "UA-123-1", "AW-123", "ca-pub-1234567890", "Meta Pixel (15-16 digit)"],
    }


def _err(code: str, message: str) -> dict:
    return {"code": code, "message": message}


def validate_cluster(domains: list[str], signals: list[dict]) -> dict:
    """Validasi klaster berdasarkan domain dan sinyal pendukungnya.

    `signals`: daftar `{"signal_class": ..., "value": ...}`. Sinyal ganda (kelas+nilai sama) dihitung sekali.
    Pemanggil bertanggung jawab bahwa nilai sinyal memang dibagikan oleh domain-domain klaster ini.

    Mengembalikan dict dengan `valid`/`status`, `errors`, `warnings`, domain unik (eTLD+1), kelas sinyal independen,
    dan `recommended_item_codes` (semua kode klaster yang syaratnya terpenuhi; kosong bila INVALID).
    """
    errors: list[dict] = []
    warnings: list[dict] = []

    dd = dedupe_domains_detailed(domains)
    for r in dd["rejected"]:
        warnings.append({"code": "domain_rejected", "message": f"domain diabaikan: {r['input']!r} ({r['message']})", "input": r["input"]})
    unique_domains = dd["unique"]

    independent: dict[tuple[str, str], str] = {}  # (kelas, nilai-normal) -> kelas
    weak: set[tuple[str, str]] = set()
    for i, sig in enumerate(signals):
        if not isinstance(sig, dict):
            warnings.append({"code": "signal_ignored", "message": f"sinyal #{i} bukan objek; diabaikan"})
            continue
        cls = sig.get("signal_class")
        value = sig.get("value")
        if cls not in ALL_SIGNALS:
            warnings.append({"code": "signal_ignored", "message": f"sinyal #{i}: signal_class {cls!r} tidak dikenal; diabaikan. Valid: {sorted(ALL_SIGNALS)}"})
            continue
        text = "" if value is None else str(value).strip()
        if not text:
            warnings.append({"code": "signal_ignored", "message": f"sinyal #{i} ({cls}): value kosong; diabaikan"})
            continue
        key = (cls, text.casefold())
        if cls in WEAK_SIGNALS:
            weak.add(key)
        else:
            if key in independent:
                warnings.append({"code": "signal_duplicate", "message": f"sinyal {cls}={text!r} ganda; dihitung sekali"})
            independent[key] = cls
            if cls == TRACKER_ID and not any(p.match(text) for p in _TRACKER_FORMATS):
                warnings.append({"code": "tracker_id_format", "message": f"tracker_id {text!r} tidak cocok format yang dikenal (G-, GTM-, UA-, AW-, ca-pub-, Pixel)"})

    classes = sorted(set(independent.values()))
    n_signals = len(independent)

    if not unique_domains:
        errors.append(_err("no_domains", "klaster tidak punya domain valid"))
    if n_signals == 0 and not weak:
        errors.append(_err("no_signals", "klaster tidak punya sinyal pendukung"))
    elif n_signals == 0:
        errors.append(
            _err(
                "weak_signals_only",
                "Sinyal lemah (ns_pair, shared_ip, asn) tidak boleh berdiri sendiri: klaster harus punya minimal 1 sinyal "
                "independen (favicon_hash, tracker_id, tls_san, apk_cert, naming_pattern).",
            )
        )
    elif weak:
        warnings.append({"code": "weak_signals_not_counted", "message": f"{len(weak)} sinyal lemah tidak dihitung; hanya sinyal independen yang menentukan"})

    valid = not errors
    cross_class = n_signals >= 2 and len(classes) >= MIN_INDEPENDENT_CLASSES

    codes: list[str] = []
    if valid:
        if n_signals >= 1:
            codes.append("KLASTER_SIG1")
        if cross_class:
            codes.append("KLASTER_SIG2")
            if len(unique_domains) >= MIN_DOMAINS_KLASTER_3:
                codes.append("KLASTER_3")
            if len(unique_domains) >= MIN_DOMAINS_KLASTER_10:
                codes.append("KLASTER_10")

    return {
        "valid": valid,
        "status": "VALID" if valid else "INVALID",
        "errors": errors,
        "warnings": warnings,
        "unique_domains": unique_domains,
        "unique_domain_count": len(unique_domains),
        "domain_groups": dd["groups"],
        "rejected_domains": dd["rejected"],
        "independent_classes": classes,
        "independent_class_count": len(classes),
        "independent_signal_count": n_signals,
        "weak_signal_count": len(weak),
        "cross_class_valid": cross_class,
        "recommended_item_codes": codes,
        "highest_item_code": _highest(codes),
        "points_by_code": {c: CLUSTER_ITEM_POINTS[c] for c in codes},
    }


def _highest(codes: list[str]) -> str | None:
    """Kode dengan poin tertinggi (seri: syarat paling ketat, yaitu urutan terakhir)."""
    best = None
    for c in codes:
        if best is None or CLUSTER_ITEM_POINTS[c] >= CLUSTER_ITEM_POINTS[best]:
            best = c
    return best

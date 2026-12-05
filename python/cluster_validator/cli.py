"""CLI: JSON masuk lewat stdin atau --input, JSON keluar lewat stdout.

  python -m cluster_validator normalize  < {"domains": ["HTTPS://WWW.Slot123.XYZ:8443/x?y=1"]}
  python -m cluster_validator dedupe     < {"domains": [...]}
  python -m cluster_validator validate   < {"domains": [...], "signals": [{"signal_class": "...", "value": "..."}]}
  python -m cluster_validator track  --state state.json [--commit] < {seed_domain, cluster_id, domains, signals, claims}
  python -m cluster_validator export --state state.json < {"seed_domain": ..., "cluster_id": ...}
  python -m cluster_validator state  --state state.json
  python -m cluster_validator catalog

Kode keluar: 0 = berhasil (termasuk klaster INVALID, lihat `valid`); 2 = input/penggunaan salah (JSON error di stdout).
`track` tanpa --commit hanya menghitung (state tidak berubah); dengan --commit state disimpan ke --state.
"""
from __future__ import annotations

import argparse
import json
import sys

from .domains import dedupe_domains_detailed, normalize_domain
from .errors import ClusterValidatorError, DomainError
from .signals import signal_catalog, validate_cluster
from .tracker import ScoreCapTracker


class _Parser(argparse.ArgumentParser):
    def error(self, message):  # argparse biasanya menulis ke stderr dan exit(2) sendiri
        raise ClusterValidatorError(message, code="usage")


def _build_parser() -> argparse.ArgumentParser:
    p = _Parser(prog="cluster_validator", description="Normalisasi domain, validasi klaster, dan pelacak cap skor.")
    sub = p.add_subparsers(dest="command", required=True, parser_class=_Parser)
    for name, help_ in [
        ("normalize", "normalisasi daftar domain/URL"),
        ("dedupe", "gabungkan domain ke eTLD+1 unik"),
        ("validate", "validasi klaster (domain + sinyal)"),
        ("track", "hitung skor klaster dengan cap + pengali (--commit untuk menyimpan)"),
        ("export", "ekspor payload klaster untuk claims.json"),
        ("state", "ringkasan state"),
        ("catalog", "katalog sinyal dan aturan"),
    ]:
        sp = sub.add_parser(name, help=help_)
        sp.add_argument("-i", "--input", default="-", help="berkas JSON masukan; '-' = stdin (bawaan)")
        sp.add_argument("--state", help="path state.json (wajib untuk track/export/state)")
        sp.add_argument("--commit", action="store_true", help="track: simpan perubahan ke --state")
    return p


def _read_json(path: str, stdin) -> dict:
    try:
        raw = stdin.read() if path == "-" else open(path, encoding="utf-8").read()
    except OSError as err:
        raise ClusterValidatorError(f"tidak bisa membaca masukan: {err}", code="invalid_input") from err
    if not raw.strip():
        return {}
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as err:
        raise ClusterValidatorError(f"JSON masukan tidak valid: {err}", code="invalid_json") from err
    if not isinstance(data, dict):
        raise ClusterValidatorError("masukan harus objek JSON", code="invalid_input")
    return data


def _need(data: dict, key: str, kind):
    value = data.get(key)
    if not isinstance(value, kind):
        raise ClusterValidatorError(f"field '{key}' wajib bertipe {kind.__name__}", code="invalid_input", field=key)
    return value


def _normalize_many(domains) -> dict:
    results = []
    for raw in domains:
        try:
            results.append({"input": raw, **normalize_domain(raw)})
        except DomainError as err:
            results.append({"input": raw if isinstance(raw, str) else repr(raw), "error": err.to_dict()})
    detail = dedupe_domains_detailed(domains)
    return {"results": results, "unique_etld_plus_one": detail["unique"], "groups": detail["groups"], "rejected": detail["rejected"]}


def run(argv: list[str], stdin) -> dict:
    args = _build_parser().parse_args(argv)
    cmd = args.command

    if cmd == "catalog":
        cfg = ScoreCapTracker().summary()["config"]
        return {
            **signal_catalog(),
            "quota_rules": {
                "cluster_cap_points": cfg["cluster_cap"],
                "full_multiplier_first_clusters": cfg["full_multiplier_clusters"],
                "full_multiplier_first_submissions": cfg["full_multiplier_submissions"],
                "reduced_multiplier": cfg["reduced_multiplier"],
                "note": "Klaster ke-5 dst. dan submission ke-61 dst. dihitung 0.5x; pengali klaster dan submission dikalikan.",
            },
        }

    if cmd in ("track", "export", "state") and not args.state:
        raise ClusterValidatorError("--state wajib untuk perintah ini", code="usage")

    if cmd == "state":
        return ScoreCapTracker.load(args.state).summary()

    data = _read_json(args.input, stdin)

    if cmd == "normalize":
        domains = data.get("domains", [data["domain"]] if "domain" in data else None)
        if not isinstance(domains, list):
            raise ClusterValidatorError("field 'domains' (list) atau 'domain' (string) wajib", code="invalid_input")
        return _normalize_many(domains)
    if cmd == "dedupe":
        return dedupe_domains_detailed(_need(data, "domains", list))
    if cmd == "validate":
        return validate_cluster(_need(data, "domains", list), _need(data, "signals", list))

    if cmd == "track":
        tracker = ScoreCapTracker.load(args.state)
        kwargs = {"claims": data.get("claims", []), "domains": _need(data, "domains", list), "signals": _need(data, "signals", list)}
        seed, cluster = _need(data, "seed_domain", str), _need(data, "cluster_id", str)
        if args.commit:
            out = tracker.record(seed, cluster, **kwargs)
            tracker.save(args.state)
        else:
            out = tracker.preview(seed, cluster, **kwargs)
        return {"committed": bool(args.commit), **out, "state": tracker.summary() if args.commit else None}

    if cmd == "export":
        tracker = ScoreCapTracker.load(args.state)
        return tracker.export_cluster_payload(_need(data, "seed_domain", str), _need(data, "cluster_id", str))

    raise ClusterValidatorError(f"perintah tidak dikenal: {cmd}", code="usage")  # pragma: no cover


def main(argv: list[str] | None = None, stdin=None, stdout=None) -> int:
    stdin = stdin if stdin is not None else sys.stdin
    stdout = stdout if stdout is not None else sys.stdout
    try:
        result = run(sys.argv[1:] if argv is None else argv, stdin)
        code = 0
    except ClusterValidatorError as err:
        result, code = {"error": err.to_dict()}, 2
    print(json.dumps(result, ensure_ascii=False, indent=2 if stdout.isatty() else None), file=stdout)
    return code

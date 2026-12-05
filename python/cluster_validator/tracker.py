"""ScoreCapTracker: cap 20 poin per klaster, pengali klaster (4 pertama 1.0x), pengali submission (60 pertama 1.0x).

Aturan:
  * Cap klaster: total poin klaim satu klaster paling banyak `cluster_cap` (20); kelebihan dipotong + peringatan.
  * Pengali klaster: klaster ke-1..4 = 1.0x, klaster ke-5 dst. = 0.5x (urutan = urutan pendaftaran pertama).
  * Pengali submission: submission ke-1..60 (unik per `seed_domain` ter-normalisasi) = 1.0x, ke-61 dst. = 0.5x.
  * Poin efektif = poin setelah cap x pengali klaster x pengali submission. Kedua pengali dikalikan; spesifikasi tidak
    menyebut interaksinya, jadi keduanya ditampilkan terpisah (`cluster_multiplier`, `submission_multiplier`).
State dapat diekspor/diimpor sebagai JSON (`state.json`).
"""
from __future__ import annotations

import copy
import json
import os
import re

from .domains import normalize_domain
from .errors import ClusterNotFoundError, ClusterValidatorError
from .signals import validate_cluster

STATE_VERSION = 1
_CLUSTER_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
_ITEM_CODE_RE = re.compile(r"^[A-Z0-9_]{1,40}$")


def _check_cluster_id(cluster_id) -> str:
    if not isinstance(cluster_id, str) or not _CLUSTER_ID_RE.match(cluster_id):
        raise ClusterValidatorError("cluster_id harus string 1-64 karakter: huruf, angka, '_', '.', ':', '-'", code="invalid_cluster_id", input=repr(cluster_id))
    return cluster_id


class ScoreCapTracker:
    def __init__(
        self,
        *,
        cluster_cap: int = 20,
        full_multiplier_clusters: int = 4,
        full_multiplier_submissions: int = 60,
        reduced_multiplier: float = 0.5,
    ):
        self.cluster_cap = cluster_cap
        self.full_multiplier_clusters = full_multiplier_clusters
        self.full_multiplier_submissions = full_multiplier_submissions
        self.reduced_multiplier = reduced_multiplier
        self._submissions: list[str] = []  # seed_domain ter-normalisasi, urutan pendaftaran
        self._clusters: dict[str, dict] = {}  # cluster_id -> data, urutan pendaftaran

    # ---- pengali ----------------------------------------------------------------

    def _multiplier(self, ordinal: int, full_count: int) -> float:
        return 1.0 if ordinal <= full_count else self.reduced_multiplier

    def cluster_multiplier(self, ordinal: int) -> float:
        return self._multiplier(ordinal, self.full_multiplier_clusters)

    def submission_multiplier(self, ordinal: int) -> float:
        return self._multiplier(ordinal, self.full_multiplier_submissions)

    # ---- pendaftaran --------------------------------------------------------------

    def register_submission(self, seed_domain: str) -> dict:
        """Daftarkan submission (unik per seed_domain). Idempotent."""
        host = normalize_domain(seed_domain)["normalized_host"]
        is_new = host not in self._submissions
        if is_new:
            self._submissions.append(host)
        ordinal = self._submissions.index(host) + 1
        return {"seed_domain": host, "ordinal": ordinal, "multiplier": self.submission_multiplier(ordinal), "is_new": is_new}

    def register_cluster(self, cluster_id: str, *, domains=None, signals=None, seed_domain: str | None = None) -> dict:
        """Daftarkan klaster (idempotent). `domains`/`signals`, bila diberikan, menggantikan data klaster."""
        _check_cluster_id(cluster_id)
        is_new = cluster_id not in self._clusters
        c = self._clusters.setdefault(cluster_id, {"domains": [], "signals": [], "claims": {}, "seed_domains": []})
        if domains is not None:
            c["domains"] = list(domains)
        if signals is not None:
            c["signals"] = [dict(s) if isinstance(s, dict) else s for s in signals]
        if seed_domain is not None:
            host = normalize_domain(seed_domain)["normalized_host"]
            if host not in c["seed_domains"]:
                c["seed_domains"].append(host)
        ordinal = list(self._clusters).index(cluster_id) + 1
        return {"cluster_id": cluster_id, "ordinal": ordinal, "multiplier": self.cluster_multiplier(ordinal), "is_new": is_new}

    def set_claims(self, cluster_id: str, claims) -> list[dict]:
        """Ganti klaim klaster. `claims`: [{item_code, points}]. item_code ganda dihitung sekali (yang pertama)."""
        if cluster_id not in self._clusters:
            raise ClusterNotFoundError(f"klaster {cluster_id!r} belum terdaftar", cluster_id=cluster_id)
        warnings: list[dict] = []
        stored: dict[str, int] = {}
        for i, claim in enumerate(claims):
            if not isinstance(claim, dict):
                raise ClusterValidatorError(f"claims[{i}] harus objek", code="invalid_claim")
            code, points = claim.get("item_code"), claim.get("points")
            if not isinstance(code, str) or not _ITEM_CODE_RE.match(code):
                raise ClusterValidatorError(f"claims[{i}].item_code tidak valid: {code!r}", code="invalid_claim")
            if isinstance(points, bool) or not isinstance(points, int) or points < 0:
                raise ClusterValidatorError(f"claims[{i}].points harus bilangan bulat >= 0", code="invalid_claim")
            if code in stored:
                warnings.append({"code": "duplicate_item_code", "message": f"item_code {code} ganda; hanya yang pertama dihitung"})
                continue
            stored[code] = points
        self._clusters[cluster_id]["claims"] = stored
        return warnings

    # ---- skor -----------------------------------------------------------------------

    def score_cluster(self, cluster_id: str, seed_domain: str | None = None) -> dict:
        if cluster_id not in self._clusters:
            raise ClusterNotFoundError(f"klaster {cluster_id!r} belum terdaftar", cluster_id=cluster_id)
        c = self._clusters[cluster_id]
        raw = sum(c["claims"].values())
        capped = min(raw, self.cluster_cap)
        c_ord = list(self._clusters).index(cluster_id) + 1
        c_mult = self.cluster_multiplier(c_ord)

        s_ord, s_mult = None, 1.0
        if seed_domain is not None:
            host = normalize_domain(seed_domain)["normalized_host"]
            if host not in self._submissions:
                raise ClusterNotFoundError(f"submission {host!r} belum terdaftar", seed_domain=host)
            s_ord = self._submissions.index(host) + 1
            s_mult = self.submission_multiplier(s_ord)

        warnings: list[dict] = []
        if raw > self.cluster_cap:
            warnings.append({"code": "cap_exceeded", "message": f"Total poin klaster {cluster_id} ({raw}) melebihi cap {self.cluster_cap}; poin efektif dipotong menjadi {capped} (terpotong {raw - capped})."})
        if c_mult != 1.0:
            warnings.append({"code": "cluster_multiplier_reduced", "message": f"Klaster ke-{c_ord} (> {self.full_multiplier_clusters} klaster pertama) dihitung {c_mult}x."})
        if s_mult != 1.0:
            warnings.append({"code": "submission_multiplier_reduced", "message": f"Submission ke-{s_ord} (> {self.full_multiplier_submissions} submission pertama) dihitung {s_mult}x."})

        combined = c_mult * s_mult
        return {
            "cluster_id": cluster_id,
            "raw_points": raw,
            "cap": self.cluster_cap,
            "capped_points": capped,
            "cap_applied": raw > self.cluster_cap,
            "truncated_points": max(0, raw - self.cluster_cap),
            "cluster_ordinal": c_ord,
            "cluster_multiplier": c_mult,
            "submission_ordinal": s_ord,
            "submission_multiplier": s_mult,
            "combined_multiplier": combined,
            "effective_points": capped * combined,
            "warnings": warnings,
        }

    def record(self, seed_domain: str, cluster_id: str, *, claims=(), domains=None, signals=None) -> dict:
        """Daftarkan submission + klaster, simpan klaim, lalu hitung skor. MENGUBAH state (simpan sendiri lewat save())."""
        submission = self.register_submission(seed_domain)
        cluster = self.register_cluster(cluster_id, domains=domains, signals=signals, seed_domain=seed_domain)
        claim_warnings = self.set_claims(cluster_id, claims)
        score = self.score_cluster(cluster_id, seed_domain)
        validation = validate_cluster(self._clusters[cluster_id]["domains"], self._clusters[cluster_id]["signals"])

        supported = set(validation["recommended_item_codes"])
        unsupported = [c for c in self._clusters[cluster_id]["claims"] if c.startswith("KLASTER_") and c not in supported]
        warnings = claim_warnings + score["warnings"]
        for code in unsupported:
            warnings.append({"code": "cluster_claim_unsupported", "message": f"{code} diklaim tetapi tidak didukung data klaster (lihat validation.errors dan recommended_item_codes)."})
        return {
            "seed_domain": submission["seed_domain"],
            "submission": submission,
            "cluster": cluster,
            "validation": validation,
            "score": score,
            "claims": [{"item_code": k, "points": v} for k, v in self._clusters[cluster_id]["claims"].items()],
            "cluster_claims_unsupported": unsupported,
            "warnings": warnings,
        }

    def preview(self, seed_domain: str, cluster_id: str, **kwargs) -> dict:
        """Seperti record(), tetapi pada salinan: state asli tidak berubah (untuk uji coba / dry-run)."""
        return copy.deepcopy(self).record(seed_domain, cluster_id, **kwargs)

    # ---- ekspor ke claims.json ---------------------------------------------------------

    def export_cluster_payload(self, seed_domain: str, cluster_id: str) -> dict:
        """JSON siap gabung ke claims.json: seed_domain ter-normalisasi, cluster_claim (eTLD+1 unik), item_code lolos validasi."""
        if cluster_id not in self._clusters:
            raise ClusterNotFoundError(f"klaster {cluster_id!r} belum terdaftar", cluster_id=cluster_id)
        host = normalize_domain(seed_domain)["normalized_host"]
        c = self._clusters[cluster_id]
        validation = validate_cluster(c["domains"], c["signals"])
        warnings = list(validation["warnings"])
        if host not in c["seed_domains"]:
            warnings.append({"code": "seed_not_registered", "message": f"{host} belum tercatat pada klaster {cluster_id}"})
        return {
            "seed_domain": host,
            "cluster_claim": validation["unique_domains"],
            "item_codes": validation["recommended_item_codes"],
            "cluster_id": cluster_id,
            "valid": validation["valid"],
            "errors": validation["errors"],
            "warnings": warnings,
        }

    # ---- ringkasan + persistensi ---------------------------------------------------------

    def summary(self) -> dict:
        return {
            "submission_count": len(self._submissions),
            "cluster_count": len(self._clusters),
            "next_submission_ordinal": len(self._submissions) + 1,
            "next_submission_multiplier": self.submission_multiplier(len(self._submissions) + 1),
            "next_cluster_ordinal": len(self._clusters) + 1,
            "next_cluster_multiplier": self.cluster_multiplier(len(self._clusters) + 1),
            "config": self._config(),
            "submissions": [
                {"seed_domain": s, "ordinal": i, "multiplier": self.submission_multiplier(i)} for i, s in enumerate(self._submissions, 1)
            ],
            "clusters": [
                {
                    "cluster_id": cid,
                    "ordinal": i,
                    "multiplier": self.cluster_multiplier(i),
                    "seed_domains": c["seed_domains"],
                    "domain_count": len(c["domains"]),
                    "raw_points": sum(c["claims"].values()),
                }
                for i, (cid, c) in enumerate(self._clusters.items(), 1)
            ],
        }

    def _config(self) -> dict:
        return {
            "cluster_cap": self.cluster_cap,
            "full_multiplier_clusters": self.full_multiplier_clusters,
            "full_multiplier_submissions": self.full_multiplier_submissions,
            "reduced_multiplier": self.reduced_multiplier,
        }

    def to_dict(self) -> dict:
        return {"version": STATE_VERSION, "config": self._config(), "submissions": list(self._submissions), "clusters": copy.deepcopy(self._clusters)}

    @classmethod
    def from_dict(cls, data: dict) -> "ScoreCapTracker":
        if not isinstance(data, dict) or data.get("version") != STATE_VERSION:
            raise ClusterValidatorError("format state tidak dikenal", code="state_corrupt")
        t = cls(**data.get("config", {}))
        t._submissions = list(data.get("submissions", []))
        t._clusters = copy.deepcopy(data.get("clusters", {}))
        return t

    def save(self, path: str | os.PathLike) -> None:
        """Tulis state ke JSON secara atomik (tmp + rename; bila rename tidak didukung, tulis langsung)."""
        path = os.fspath(path)
        text = json.dumps(self.to_dict(), indent=2, ensure_ascii=False)
        tmp = f"{path}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(text)
        try:
            os.replace(tmp, path)
        except OSError:
            with open(path, "w", encoding="utf-8") as f:
                f.write(text)
            try:
                os.unlink(tmp)
            except OSError:
                pass

    @classmethod
    def load(cls, path: str | os.PathLike) -> "ScoreCapTracker":
        """Muat state; berkas belum ada = tracker baru. State rusak -> error (kuota tidak di-reset diam-diam)."""
        try:
            with open(path, encoding="utf-8") as f:
                data = json.load(f)
        except FileNotFoundError:
            return cls()
        except json.JSONDecodeError as err:
            raise ClusterValidatorError(f"state.json rusak: {err}", code="state_corrupt") from err
        return cls.from_dict(data)

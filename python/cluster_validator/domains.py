"""Normalisasi domain dan deduplikasi ke eTLD+1.

eTLD+1 dihitung dengan `tldextract` memakai snapshot Public Suffix List yang ikut terpasang (tanpa unduhan jaringan),
jadi hasilnya deterministik dan jalan tanpa internet. Bagian PRIVATE dari PSL ikut dihitung (mis. `a.blogspot.com` dan
`b.blogspot.com` adalah dua domain terdaftar berbeda, seperti perilaku peramban); matikan lewat `include_private=False`.
"""
from __future__ import annotations

import ipaddress
import re
from functools import lru_cache
from urllib.parse import urlsplit

import tldextract

from .errors import DomainError

_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")


@lru_cache(maxsize=2)
def _extractor(include_private: bool) -> tldextract.TLDExtract:
    # suffix_list_urls=() -> hanya snapshot bawaan paket; cache_dir=None -> tidak menulis ke disk.
    return tldextract.TLDExtract(suffix_list_urls=(), cache_dir=None, include_psl_private_domains=include_private)


def _registered(extract: tldextract.TLDExtract, host: str) -> str:
    """eTLD+1 dari `host`, atau "" bila host tidak punya domain terdaftar (mis. `localhost`, `co.uk`)."""
    r = extract(host)
    # `top_domain_under_public_suffix` (tldextract >= 5.3) menggantikan `registered_domain`.
    reg = r.top_domain_under_public_suffix if hasattr(r, "top_domain_under_public_suffix") else r.registered_domain
    if reg:
        return reg
    if not r.suffix:
        # TLD tidak ada di PSL (mis. .example, .test, .local): aturan implisit PSL "*" menjadikan label terakhir
        # sebagai public suffix, jadi eTLD+1 = dua label terakhir.
        labels = host.split(".")
        if len(labels) >= 2 and not labels[-1].isdigit():
            return ".".join(labels[-2:])
    return ""


def _extract_host(raw: str) -> str:
    if not isinstance(raw, str):
        raise DomainError("input domain harus string", code="invalid_domain", input=repr(raw))
    text = raw.strip()
    if not text:
        raise DomainError("input domain kosong", input=raw)
    if any(ch.isspace() for ch in text):
        raise DomainError("domain tidak boleh mengandung spasi", input=raw)
    if "://" not in text and not text.startswith("//"):
        text = "//" + text  # tanpa skema: paksa urlsplit membaca bagian awal sebagai host
    try:
        host = urlsplit(text).hostname  # sudah huruf kecil; membuang userinfo, port, path, query, fragment
    except ValueError as err:
        raise DomainError(f"URL tidak dapat diurai: {err}", input=raw) from err
    if not host:
        raise DomainError("host tidak ditemukan pada input", input=raw)
    return host.rstrip(".")


def normalize_domain(raw: str, *, include_private: bool = True) -> dict:
    """Normalisasi satu domain/URL mentah.

    Mengembalikan:
      normalized_host: huruf kecil, tanpa skema/`www.`/path/query/port (IDN dikonversi ke punycode `xn--`)
      etld_plus_one:   domain terdaftar (mis. `m.slot123.xyz` -> `slot123.xyz`)
      is_subdomain:    True bila `normalized_host` masih punya label di depan eTLD+1 (setelah `www.` dibuang)

    Raises DomainError untuk input kosong, alamat IP, host tanpa domain terdaftar (mis. `localhost`, `co.uk`),
    atau label yang tidak sah.
    """
    host = _extract_host(raw)
    try:
        ipaddress.ip_address(host.strip("[]"))
    except ValueError:
        pass
    else:
        raise DomainError("alamat IP bukan domain", code="ip_address", input=raw)

    try:
        host = host.encode("idna").decode("ascii")
    except UnicodeError as err:
        raise DomainError("label IDN tidak sah", input=raw) from err
    host = host.lower()
    if len(host) > 253 or not all(_LABEL_RE.match(label) for label in host.split(".")):
        raise DomainError("host mengandung label/karakter yang tidak sah", input=raw)

    ext = _extractor(include_private)
    # Buang awalan `www.` hanya bila sisanya masih domain yang valid (`www.com` tetap `www.com`).
    while host.startswith("www."):
        if not _registered(ext, host[4:]):
            break
        host = host[4:]

    registered = _registered(ext, host)
    if not registered:
        raise DomainError("host tidak punya domain terdaftar (eTLD+1)", code="no_registered_domain", input=raw)
    return {
        "normalized_host": host,
        "etld_plus_one": registered,
        "is_subdomain": host != registered,
    }


def dedupe_domains_detailed(domains, *, include_private: bool = True) -> dict:
    """Gabungkan daftar domain ke eTLD+1 unik (urutan kemunculan pertama dipertahankan).

    Mengembalikan:
      unique:   daftar eTLD+1 unik
      groups:   {eTLD+1: [normalized_host unik, ...]}
      rejected: [{input, code, message}] untuk input yang tidak bisa dinormalisasi
    """
    groups: dict[str, list[str]] = {}
    rejected: list[dict] = []
    for raw in domains:
        try:
            n = normalize_domain(raw, include_private=include_private)
        except DomainError as err:
            rejected.append({"input": raw if isinstance(raw, str) else repr(raw), "code": err.code, "message": err.message})
            continue
        hosts = groups.setdefault(n["etld_plus_one"], [])
        if n["normalized_host"] not in hosts:
            hosts.append(n["normalized_host"])
    return {"unique": list(groups), "groups": groups, "rejected": rejected}


def dedupe_domains(domains, *, strict: bool = False, include_private: bool = True) -> list[str]:
    """Daftar eTLD+1 unik. Input yang tidak valid dilewati, atau menimbulkan DomainError bila `strict=True`."""
    detail = dedupe_domains_detailed(domains, include_private=include_private)
    if strict and detail["rejected"]:
        first = detail["rejected"][0]
        raise DomainError(f"{first['message']}: {first['input']!r}", code=first["code"], input=first["input"])
    return detail["unique"]

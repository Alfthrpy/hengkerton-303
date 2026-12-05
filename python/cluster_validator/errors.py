"""Kesalahan terstruktur: setiap error punya `code` stabil (untuk mesin) dan `message` (untuk manusia)."""
from __future__ import annotations


class ClusterValidatorError(ValueError):
    code = "invalid_input"

    def __init__(self, message: str, *, code: str | None = None, **extra):
        super().__init__(message)
        if code:
            self.code = code
        self.message = message
        self.extra = extra

    def to_dict(self) -> dict:
        return {"code": self.code, "message": self.message, **self.extra}


class DomainError(ClusterValidatorError):
    """Input domain tidak bisa dinormalisasi (kosong, IP, tanpa eTLD+1, karakter tidak sah, ...)."""

    code = "invalid_domain"


class ClusterNotFoundError(ClusterValidatorError):
    code = "cluster_not_found"

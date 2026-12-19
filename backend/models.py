from __future__ import annotations

from typing import Literal
from pydantic import BaseModel, Field, field_validator, model_validator


class AsientoIn(BaseModel):
    id: str = Field(..., min_length=8, max_length=64)
    fecha: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")
    acreedor: str = Field(..., min_length=1, max_length=60)
    deudor: str = Field(..., min_length=1, max_length=60)
    monto_centavos: int = Field(..., gt=0, le=100_000_000_000)
    tipo: Literal["prestamo", "pago"] = "prestamo"
    concepto: str = Field(default="", max_length=200)
    creado_por: str = Field(..., min_length=1, max_length=60)
    creado_at: str = Field(..., min_length=10, max_length=40)
    anulado: bool = False
    anulado_at: str | None = Field(default=None, max_length=40)
    anulado_por: str | None = Field(default=None, max_length=60)

    @field_validator("acreedor", "deudor", "creado_por", "concepto")
    @classmethod
    def strip_text(cls, v: str) -> str:
        return " ".join(v.strip().split())

    @field_validator("anulado_por")
    @classmethod
    def strip_optional_text(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = " ".join(v.strip().split())
        return cleaned or None

    @model_validator(mode="after")
    def check_distinct_people(self) -> "AsientoIn":
        if self.acreedor.lower() == self.deudor.lower():
            raise ValueError("El acreedor y el deudor no pueden ser la misma persona.")
        return self


class AsientoOut(AsientoIn):
    server_seq: int


class SyncRequest(BaseModel):
    device_id: str = Field(..., min_length=4, max_length=64)
    last_server_seq: int = Field(default=0, ge=0)
    asientos: list[AsientoIn] = Field(default_factory=list, max_length=500)


class SyncResponse(BaseModel):
    server_seq: int
    aceptados: list[str]
    cambios: list[AsientoOut]
    server_time: str


class HealthResponse(BaseModel):
    status: str
    asientos_total: int
    asientos_activos: int
    server_seq: int
    server_time: str


class ParSaldoOut(BaseModel):
    deudor: str
    acreedor: str
    monto_centavos: int

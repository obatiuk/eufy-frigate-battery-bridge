"""Experimental Layer 2 external HTTP privacy-mask detector using FastAPI and YOLO-World.

Implements the eufy-frigate-battery-bridge v1 POST /detect JSON contract for open-vocabulary
targets (such as "television screen", "wall mirror", or "bedroom window") with optional
Authorization: Bearer authentication and GET /healthz liveness probing.
"""

import base64
import binascii
import hmac
import io
import logging
import os
import threading
import time
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Final, Self

from fastapi import FastAPI, Header, HTTPException
from PIL import Image, UnidentifiedImageError
from pydantic import BaseModel, Field
from ultralytics import YOLOWorld

logger = logging.getLogger("mask_detector.yoloworld")

CONTRACT_VERSION: Final[int] = 1
DEFAULT_MODEL_NAME: Final[str] = "yolov8s-worldv2.pt"
DEFAULT_MIN_CONFIDENCE: Final[float] = 0.25
MIN_PREDICT_CONFIDENCE: Final[float] = 0.05
MIN_BOX_EXTENT: Final[float] = 1e-4
MAX_IMAGE_BYTES: Final[int] = 10 * 1024 * 1024
MAX_BASE64_CHARS: Final[int] = ((MAX_IMAGE_BYTES + 2) // 3) * 4
BEARER_PREFIX: Final[str] = "Bearer "


@dataclass(frozen=True, slots=True)
class DetectorSettings:
    """Immutable runtime settings resolved once from environment variables."""

    model_name: str
    token: str
    device: str

    @classmethod
    def from_env(cls) -> Self:
        return cls(
            model_name=os.environ.get("YOLOWORLD_MODEL", DEFAULT_MODEL_NAME).strip() or DEFAULT_MODEL_NAME,
            token=os.environ.get("MASK_DETECTOR_TOKEN", "").strip(),
            device=os.environ.get("YOLOWORLD_DEVICE", "").strip(),
        )


class TargetSpec(BaseModel):
    """Single requested privacy-mask target from the bridge v1 request."""

    id: str = Field(min_length=1)
    target: str = Field(min_length=1)
    approx_box: list[float] | None = None
    min_confidence: float = Field(default=DEFAULT_MIN_CONFIDENCE, ge=0.0, le=1.0)


class DetectRequest(BaseModel):
    """Bridge v1 POST /detect JSON request payload."""

    version: int = Field(default=CONTRACT_VERSION)
    camera: str = Field(min_length=1)
    width: int = Field(gt=0)
    height: int = Field(gt=0)
    image_jpeg_base64: str = Field(min_length=1)
    targets: list[TargetSpec] = Field(default_factory=list)


class DetectionEntry(BaseModel):
    """Single normalized [x, y, w, h] detection entry returned to the bridge."""

    id: str | None = None
    target: str
    box: list[float]
    score: float


class DetectResponse(BaseModel):
    """Bridge v1 POST /detect JSON response payload."""

    version: int = CONTRACT_VERSION
    model: str
    inference_ms: int
    detections: list[DetectionEntry]


class YoloWorldDetectorService:
    """Lazy-loading YOLO-World inference wrapper for open-vocabulary text prompts."""

    __slots__ = ("_settings", "_model", "_active_classes", "_lock")

    def __init__(self, settings: DetectorSettings) -> None:
        self._settings = settings
        self._model: YOLOWorld | None = None
        self._active_classes: tuple[str, ...] = ()
        self._lock = threading.Lock()

    @property
    def model_name(self) -> str:
        return self._settings.model_name

    def detect(self, image: Image.Image, targets: Sequence[TargetSpec]) -> list[DetectionEntry]:
        if not targets:
            return []
        prompt_min_conf: dict[str, float] = {}
        for item in targets:
            prompt = item.target.strip().lower()
            if prompt:
                prev = prompt_min_conf.get(prompt)
                prompt_min_conf[prompt] = item.min_confidence if prev is None else min(prev, item.min_confidence)
        if not prompt_min_conf:
            return []
        prompts = tuple(prompt_min_conf)

        min_conf = min(prompt_min_conf.values())
        predict_kwargs: dict[str, object] = {"conf": max(MIN_PREDICT_CONFIDENCE, min_conf), "verbose": False}
        if self._settings.device:
            predict_kwargs["device"] = self._settings.device

        with self._lock:
            model = self._ensure_model()
            if prompts != self._active_classes:
                model.set_classes(list(prompts))
                self._active_classes = prompts
            results = model.predict(image, **predict_kwargs)
        if not results:
            return []

        img_w, img_h = image.size
        if img_w <= 0 or img_h <= 0:
            return []

        boxes = results[0].boxes
        if boxes is None or len(boxes) == 0:
            return []

        detections: list[DetectionEntry] = []
        for xyxy, conf_t, cls_t in zip(boxes.xyxy.tolist(), boxes.conf.tolist(), boxes.cls.tolist(), strict=True):
            cls_idx = int(cls_t)
            if cls_idx < 0 or cls_idx >= len(prompts):
                continue
            prompt = prompts[cls_idx]
            score = _clamp_unit(float(conf_t))
            if score < prompt_min_conf[prompt]:
                continue
            box = _xyxy_to_normalized_box(xyxy, img_w, img_h)
            if box is None:
                continue
            detections.append(
                DetectionEntry(
                    target=prompt,
                    box=box,
                    score=round(score, 4),
                )
            )
        return detections

    def _ensure_model(self) -> YOLOWorld:
        if self._model is None:
            logger.info("Loading YOLO-World model %s", self._settings.model_name)
            self._model = YOLOWorld(self._settings.model_name)
        return self._model


settings = DetectorSettings.from_env()
service = YoloWorldDetectorService(settings)
app = FastAPI(title="Experimental YOLO-World Privacy Mask Detector", version="1.0.0")


@app.get("/healthz")
def healthz() -> dict[str, bool]:
    """Unauthenticated container liveness endpoint."""
    return {"ok": True}


@app.post("/detect", response_model=DetectResponse)
def detect(
    payload: DetectRequest,
    authorization: str | None = Header(default=None),
) -> DetectResponse:
    """Detect open-vocabulary privacy-mask targets on a clean JPEG frame (v1 contract)."""
    _verify_bearer_token(settings.token, authorization)
    if payload.version != CONTRACT_VERSION:
        raise HTTPException(status_code=400, detail=f"Unsupported contract version: {payload.version}")

    started = time.perf_counter()
    image = _decode_jpeg(payload.image_jpeg_base64)
    detections = service.detect(image, payload.targets)
    elapsed_ms = round((time.perf_counter() - started) * 1000)
    return DetectResponse(
        version=CONTRACT_VERSION,
        model=service.model_name,
        inference_ms=elapsed_ms,
        detections=detections,
    )


def _verify_bearer_token(expected: str, authorization: str | None) -> None:
    if not expected:
        return
    if not authorization or not authorization.startswith(BEARER_PREFIX):
        raise HTTPException(
            status_code=401,
            detail="Missing or invalid Bearer token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    supplied = authorization[len(BEARER_PREFIX) :].strip()
    if not hmac.compare_digest(supplied.encode("utf-8"), expected.encode("utf-8")):
        raise HTTPException(
            status_code=401,
            detail="Invalid Bearer token",
            headers={"WWW-Authenticate": "Bearer"},
        )


def _decode_jpeg(image_b64: str) -> Image.Image:
    stripped = image_b64.strip()
    if not stripped:
        raise HTTPException(status_code=400, detail="Empty base64 JPEG payload")
    if len(stripped) > MAX_BASE64_CHARS:
        raise HTTPException(status_code=413, detail="JPEG payload exceeds size limit")
    try:
        raw = base64.b64decode(stripped, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid base64 JPEG payload") from exc
    if not raw:
        raise HTTPException(status_code=400, detail="Empty JPEG payload")
    if len(raw) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="JPEG payload exceeds size limit")
    try:
        with Image.open(io.BytesIO(raw)) as img:
            return img.convert("RGB")
    except Image.DecompressionBombError as exc:
        raise HTTPException(status_code=413, detail="Image dimensions exceed safety limit") from exc
    except (UnidentifiedImageError, OSError) as exc:
        raise HTTPException(status_code=400, detail="Unreadable JPEG image") from exc


def _xyxy_to_normalized_box(xyxy: Sequence[float], img_w: int, img_h: int) -> list[float] | None:
    x1 = _clamp_unit(float(xyxy[0]) / img_w)
    y1 = _clamp_unit(float(xyxy[1]) / img_h)
    x2 = _clamp_unit(float(xyxy[2]) / img_w)
    y2 = _clamp_unit(float(xyxy[3]) / img_h)
    w = x2 - x1
    h = y2 - y1
    if w <= MIN_BOX_EXTENT or h <= MIN_BOX_EXTENT:
        return None
    return [round(x1, 4), round(y1, 4), round(w, 4), round(h, 4)]


def _clamp_unit(value: float) -> float:
    return 0.0 if value <= 0.0 else 1.0 if value >= 1.0 else value

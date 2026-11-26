from typing import Optional
from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel

from typing import Dict

from backend.app.core.database import get_system_setting, set_system_setting
from backend.app.services.port_gate_rules import get_gate_open_hours, set_gate_open_hours
from backend.app.services.image_extractor import (
    verify_gemini_api_key, list_gemini_models, DEFAULT_MODEL
)

router = APIRouter(prefix="/settings", tags=["Settings"])

class AISettingsRequest(BaseModel):
    gemini_api_key: Optional[str] = None
    # None = keep the user's saved model (do not overwrite it with a default)
    gemini_model: Optional[str] = None
    ocr_engine: Optional[str] = None

class TestKeyRequest(BaseModel):
    gemini_api_key: str
    gemini_model: Optional[str] = None

@router.get("/ai")
def get_ai_settings():
    raw_key = get_system_setting("gemini_api_key", "")
    masked_key = ""
    if raw_key:
        if len(raw_key) > 8:
            masked_key = raw_key[:4] + "..." + raw_key[-4:]
        else:
            masked_key = "********"

    model = get_system_setting("gemini_model", DEFAULT_MODEL) or DEFAULT_MODEL
    engine = get_system_setting("ocr_engine", "auto")

    return {
        "has_key": bool(raw_key),
        "masked_key": masked_key,
        "raw_key": raw_key,
        "gemini_model": model,
        "ocr_engine": engine
    }

@router.post("/ai")
def update_ai_settings(req: AISettingsRequest):
    if req.gemini_api_key is not None:
        set_system_setting("gemini_api_key", req.gemini_api_key.strip())
    if req.gemini_model and req.gemini_model.strip():
        set_system_setting("gemini_model", req.gemini_model.strip())
    if req.ocr_engine and req.ocr_engine.strip():
        set_system_setting("ocr_engine", req.ocr_engine.strip())

    return {"status": "success", "message": "Settings updated"}

@router.get("/ai/models")
def get_ai_models(api_key: Optional[str] = Query(None, description="Gemini API key (defaults to saved key)")):
    """Lists Gemini models supporting generateContent; falls back to a static list on error."""
    key = (api_key or "").strip() or get_system_setting("gemini_api_key", "")
    models, _from_api = list_gemini_models(key)
    return {"models": models}

@router.post("/ai/test")
def test_ai_key(req: TestKeyRequest):
    key = req.gemini_api_key.strip() if req.gemini_api_key else ""
    if not key:
        key = get_system_setting("gemini_api_key", "")
    if not key:
        raise HTTPException(status_code=400, detail="No Gemini API Key provided")

    model = (req.gemini_model or "").strip() or get_system_setting("gemini_model", DEFAULT_MODEL) or DEFAULT_MODEL
    result = verify_gemini_api_key(key, model)
    return result


class PortGateHoursRequest(BaseModel):
    # {"ITC": {"dry": 144, "reefer": 72, "haz": 48}}: hours before the cut-off the gate opens
    hours: Dict[str, Dict[str, int]]


class ChatSettingsRequest(BaseModel):
    provider: Optional[str] = None  # "gemini" | "groq" | "custom"
    api_key: Optional[str] = None
    model: Optional[str] = None
    base_url: Optional[str] = None


def _mask_key(raw_key: str) -> str:
    if not raw_key:
        return ""
    if len(raw_key) > 8:
        return raw_key[:4] + "..." + raw_key[-4:]
    return "********"


@router.get("/chat")
def get_chat_settings():
    provider = get_system_setting("chat_provider", "gemini") or "gemini"
    raw_chat_key = get_system_setting("chat_api_key", "")
    raw_gemini_key = get_system_setting("gemini_api_key", "")
    effective_key = raw_chat_key or (raw_gemini_key if provider == "gemini" else "")
    model = get_system_setting("chat_model", "") or (
        get_system_setting("gemini_model", DEFAULT_MODEL) if provider == "gemini" else ""
    )
    base_url = get_system_setting("chat_base_url", "")
    return {
        "provider": provider,
        "has_key": bool(effective_key),
        "using_gemini_key": bool(provider == "gemini" and not raw_chat_key and raw_gemini_key),
        "masked_key": _mask_key(raw_chat_key),
        "model": model,
        "base_url": base_url,
    }


@router.post("/chat")
def update_chat_settings(req: ChatSettingsRequest):
    if req.provider is not None:
        set_system_setting("chat_provider", req.provider.strip().lower() or "gemini")
    if req.api_key is not None:
        set_system_setting("chat_api_key", req.api_key.strip())
    if req.model is not None:
        set_system_setting("chat_model", req.model.strip())
    if req.base_url is not None:
        set_system_setting("chat_base_url", req.base_url.strip())
    return {"status": "success", "message": "Chat settings updated"}


@router.get("/port-gate-hours")
def get_port_gate_hours():
    return {"hours": get_gate_open_hours()}

@router.put("/port-gate-hours")
def update_port_gate_hours(req: PortGateHoursRequest):
    return {"hours": set_gate_open_hours(req.hours)}

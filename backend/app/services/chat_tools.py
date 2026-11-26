import json
import logging
import sqlite3
from typing import Any, Optional

from backend.app.core.config import DATA_DIR
from backend.app.core.database import get_connection
from backend.app.core.gmail import list_threads as gmail_list_threads
from backend.app.core.zalo import list_conversations as zalo_list_conversations
from backend.app.services import eport_client, log_reader, sp_itc_client

logger = logging.getLogger("backend.services.chat_tools")

MAX_ROWS = 20

TOOL_DEFINITIONS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "search_bookings",
            "description": "Tìm kiếm booking trong cơ sở dữ liệu nội bộ theo số booking, hãng tàu, tàu, cảng, trạng thái hoặc ghi chú.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "Từ khóa tìm kiếm (số booking, tên tàu, cảng, pdf_name...)"},
                    "carrier": {"type": "string", "description": "Tên hãng tàu (vd: ONE, SITC, MAERSK, COSCO...)"},
                    "status": {"type": "string", "description": "Trạng thái booking nếu có"},
                    "limit": {"type": "integer", "description": "Số kết quả tối đa (mặc định 15, tối đa 20)"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "search_containers",
            "description": "Tìm kiếm container trong cơ sở dữ liệu nội bộ theo số container, số booking/bill, hãng tàu hoặc trạng thái.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "Số container hoặc từ khóa"},
                    "booking_no": {"type": "string", "description": "Số booking hoặc bill_book"},
                    "status": {"type": "string", "description": "Từ khóa trạng thái (vd: in_yard, thông quan, event_type)"},
                    "limit": {"type": "integer", "description": "Số kết quả tối đa (mặc định 15, tối đa 20)"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_vessels",
            "description": "Tra cứu lịch tàu (vessel_schedules) đã lưu trong hệ thống theo tên tàu, chuyến hoặc cảng/site.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "Tên tàu, số chuyến hoặc site_id"},
                    "limit": {"type": "integer", "description": "Số kết quả tối đa (mặc định 15, tối đa 20)"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_dashboard_summary",
            "description": "Thống kê tổng quan số lượng booking, container, lịch tàu và phân bổ theo hãng tàu.",
            "parameters": {
                "type": "object",
                "properties": {
                    "collection_id": {"type": "integer", "description": "ID bộ sưu tập (bỏ trống để lấy tất cả)"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "check_eport_container",
            "description": "Tra cứu trực tiếp trạng thái container trên hệ thống ePort (Cát Lái / Tân Cảng).",
            "parameters": {
                "type": "object",
                "properties": {
                    "container_no": {"type": "string", "description": "Số container (vd: MSCU1234567)"},
                    "site_id": {"type": "string", "description": "Mã cảng/site ePort (mặc định CTL)"},
                },
                "required": ["container_no"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "check_sp_itc_container",
            "description": "Tra cứu trực tiếp trạng thái container trên cảng SP-ITC.",
            "parameters": {
                "type": "object",
                "properties": {
                    "container_no": {"type": "string", "description": "Số container (vd: TCNU1234567)"},
                },
                "required": ["container_no"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "search_emails",
            "description": "Tìm kiếm email booking đã đồng bộ trong Gmail (tiêu đề, người gửi, đoạn trích).",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "Từ khóa tìm kiếm email"},
                    "limit": {"type": "integer", "description": "Số kết quả tối đa (mặc định 10, tối đa 20)"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_recent_logs",
            "description": "Đọc nhật ký hệ thống (app logs) gần nhất để kiểm tra lỗi hoặc sự cố đồng bộ.",
            "parameters": {
                "type": "object",
                "properties": {
                    "level": {"type": "string", "description": "Mức log: ERROR, WARNING, INFO (mặc định ERROR)"},
                    "query": {"type": "string", "description": "Từ khóa lọc trong nội dung log"},
                    "limit": {"type": "integer", "description": "Số dòng tối đa (mặc định 15, tối đa 30)"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "prepare_zalo_message",
            "description": "Soạn sẵn tin nhắn Zalo cho một người nhận hoặc nhóm và tạo thẻ xác nhận gửi cho người dùng (KHÔNG tự động gửi).",
            "parameters": {
                "type": "object",
                "properties": {
                    "recipient_query": {"type": "string", "description": "Tên người nhận, tài xế hoặc nhóm Zalo"},
                    "message_text": {"type": "string", "description": "Nội dung tin nhắn soạn sẵn"},
                    "booking_no": {"type": "string", "description": "Số booking liên quan (nếu có)"},
                },
                "required": ["recipient_query", "message_text"],
            },
        },
    },
]


def _clamp_limit(val: Any, default: int = 15, max_val: int = MAX_ROWS) -> int:
    try:
        n = int(val)
    except (TypeError, ValueError):
        return default
    return max(1, min(n, max_val))


def _search_bookings(args: dict[str, Any]) -> dict[str, Any]:
    q = (args.get("query") or "").strip()
    carrier = (args.get("carrier") or "").strip()
    status = (args.get("status") or "").strip()
    limit = _clamp_limit(args.get("limit"), 15)

    clauses = ["1=1"]
    params: list[Any] = []
    if q:
        like = f"%{q}%"
        clauses.append(
            "(booking_no LIKE ? OR vessel LIKE ? OR port_of_discharging LIKE ? OR place_of_delivery LIKE ? OR pdf_name LIKE ? OR note LIKE ?)"
        )
        params.extend([like] * 6)
    if carrier:
        clauses.append("UPPER(carrier) LIKE UPPER(?)")
        params.append(f"%{carrier}%")
    if status:
        clauses.append("UPPER(COALESCE(status, '')) LIKE UPPER(?)")
        params.append(f"%{status}%")

    sql = f"""
        SELECT id, collection_id, booking_no, carrier, vessel, etd, cutoff_time, eport_cutoff,
               port_of_discharging, place_of_delivery, equipment_type, qty, empty_pickup_cy,
               full_return_cy, status, pdf_name, note
        FROM bookings
        WHERE {' AND '.join(clauses)}
        ORDER BY id DESC
        LIMIT ?;
    """
    params.append(limit)
    with get_connection() as conn:
        conn.row_factory = sqlite3.Row
        rows = [dict(r) for r in conn.execute(sql, params).fetchall()]
    return {"count": len(rows), "bookings": rows}


def _search_containers(args: dict[str, Any]) -> dict[str, Any]:
    q = (args.get("query") or "").strip()
    booking_no = (args.get("booking_no") or "").strip()
    status = (args.get("status") or "").strip()
    limit = _clamp_limit(args.get("limit"), 15)

    clauses = ["1=1"]
    params: list[Any] = []
    if q:
        like = f"%{q}%"
        clauses.append("(containerno LIKE ? OR bill_book LIKE ? OR load_to_vessel LIKE ? OR note LIKE ?)")
        params.extend([like] * 4)
    if booking_no:
        clauses.append("UPPER(COALESCE(bill_book, '')) LIKE UPPER(?)")
        params.append(f"%{booking_no}%")
    if status:
        like_s = f"%{status}%"
        clauses.append("(COALESCE(event_type, '') LIKE ? OR COALESCE(in_yard, '') LIKE ? OR COALESCE(custom_clearance_status, '') LIKE ?)")
        params.extend([like_s] * 3)

    sql = f"""
        SELECT id, site_id, containerno, bill_book, line_oper, iso, fel, event_type, event_time,
               in_yard, location, load_to_vessel, vessel_cutoff, custom_clearance_status, infras_fee_status
        FROM containers
        WHERE {' AND '.join(clauses)}
        ORDER BY id DESC
        LIMIT ?;
    """
    params.append(limit)
    with get_connection() as conn:
        conn.row_factory = sqlite3.Row
        rows = [dict(r) for r in conn.execute(sql, params).fetchall()]
    return {"count": len(rows), "containers": rows}


def _get_vessels(args: dict[str, Any]) -> dict[str, Any]:
    q = (args.get("query") or "").strip()
    limit = _clamp_limit(args.get("limit"), 15)
    clauses = ["1=1"]
    params: list[Any] = []
    if q:
        like = f"%{q}%"
        clauses.append("(vessel_name LIKE ? OR in_out_voyage LIKE ? OR site_id LIKE ? OR agent LIKE ?)")
        params.extend([like] * 4)

    sql = f"""
        SELECT site_id, agent, vessel_name, in_out_voyage, actual_berth_time,
               actual_departure_time, closing_time, closing_time_icd, open_ts, queried_at
        FROM vessel_schedules
        WHERE {' AND '.join(clauses)}
        ORDER BY id DESC
        LIMIT ?;
    """
    params.append(limit)
    with get_connection() as conn:
        conn.row_factory = sqlite3.Row
        rows = [dict(r) for r in conn.execute(sql, params).fetchall()]
    return {"count": len(rows), "vessels": rows}


def _get_dashboard_summary(args: dict[str, Any]) -> dict[str, Any]:
    col_id = args.get("collection_id")
    where = "WHERE collection_id = ?" if col_id is not None else ""
    params = (col_id,) if col_id is not None else ()
    with get_connection() as conn:
        total_bookings = conn.execute(f"SELECT COUNT(*) FROM bookings {where};", params).fetchone()[0]
        total_containers = conn.execute(f"SELECT COUNT(DISTINCT containerno) FROM containers {where};", params).fetchone()[0]
        total_vessels = conn.execute(f"SELECT COUNT(*) FROM vessel_schedules {where};", params).fetchone()[0]
        by_carrier = [
            {"carrier": r[0] or "Unknown", "count": r[1]}
            for r in conn.execute(
                f"SELECT carrier, COUNT(*) as c FROM bookings {where} GROUP BY carrier ORDER BY c DESC LIMIT 10;",
                params,
            ).fetchall()
        ]
    return {
        "total_bookings": total_bookings,
        "total_containers": total_containers,
        "total_vessels": total_vessels,
        "top_carriers": by_carrier,
    }


def _check_eport_container(args: dict[str, Any]) -> dict[str, Any]:
    container_no = (args.get("container_no") or "").strip().upper()
    site_id = (args.get("site_id") or "CTL").strip().upper()
    if not container_no:
        return {"error": "Thiếu số container"}
    rows = eport_client.search_containers(site_id=site_id, container_nos=container_no)
    return {"site_id": site_id, "container_no": container_no, "results": rows[:10]}


def _check_sp_itc_container(args: dict[str, Any]) -> dict[str, Any]:
    container_no = (args.get("container_no") or "").strip().upper()
    if not container_no:
        return {"error": "Thiếu số container"}
    rows = sp_itc_client.search_sp_itc_containers(container_no)
    return {"site_id": "SP-ITC", "container_no": container_no, "results": list(rows)[:10]}


def _search_emails(args: dict[str, Any]) -> dict[str, Any]:
    q = (args.get("query") or "").strip()
    limit = _clamp_limit(args.get("limit"), 10)
    data = gmail_list_threads(q=q or None, limit=limit)
    items = data.get("items") or []
    compact = [
        {
            "thread_id": t.get("thread_id"),
            "subject": t.get("subject"),
            "sender": t.get("sender_name") or t.get("sender_email"),
            "snippet": (t.get("snippet") or "")[:200],
            "last_message_at": t.get("last_message_at"),
            "has_attachments": t.get("has_attachments"),
        }
        for t in items[:limit]
    ]
    return {"count": len(compact), "emails": compact}


def _get_recent_logs(args: dict[str, Any]) -> dict[str, Any]:
    level = (args.get("level") or "ERROR").strip().upper()
    q = (args.get("query") or "").strip() or None
    limit = _clamp_limit(args.get("limit"), 15, 30)
    log_dir = DATA_DIR / "logs"
    result = log_reader.read_entries(log_dir, source="app", level=level, q=q, limit=limit)
    return {
        "total": result.get("total", 0),
        "entries": result.get("entries", [])[:limit],
    }


def _prepare_zalo_message(args: dict[str, Any]) -> dict[str, Any]:
    recipient_query = (args.get("recipient_query") or "").strip()
    message_text = (args.get("message_text") or "").strip()
    booking_no = (args.get("booking_no") or "").strip()

    matched_thread_id: Optional[str] = None
    matched_name = recipient_query
    if recipient_query:
        res = zalo_list_conversations(filter_by="all", q=recipient_query, limit=5)
        items = res.get("items") or []
        if items:
            first = items[0]
            matched_thread_id = first.get("thread_id")
            matched_name = first.get("display_name") or first.get("zalo_name") or recipient_query

    action = {
        "type": "zalo_draft",
        "threadId": matched_thread_id,
        "recipientName": matched_name,
        "text": message_text,
        "bookingNo": booking_no or None,
    }
    return {
        "_action": action,
        "status": "draft_ready",
        "recipientName": matched_name,
        "matchedThreadId": matched_thread_id,
        "messageText": message_text,
        "note": "Đã tạo thẻ xác nhận gửi Zalo cho người dùng kiểm tra và bấm xác nhận.",
    }


_HANDLERS = {
    "search_bookings": _search_bookings,
    "search_containers": _search_containers,
    "get_vessels": _get_vessels,
    "get_dashboard_summary": _get_dashboard_summary,
    "check_eport_container": _check_eport_container,
    "check_sp_itc_container": _check_sp_itc_container,
    "search_emails": _search_emails,
    "get_recent_logs": _get_recent_logs,
    "prepare_zalo_message": _prepare_zalo_message,
}


def execute_tool(name: str, raw_arguments: Any) -> tuple[dict[str, Any], Optional[dict[str, Any]]]:
    """Execute a registered chatbot tool safely. Returns (result_dict, optional_action_card)."""
    handler = _HANDLERS.get(name)
    if not handler:
        return {"error": f"Tool '{name}' không tồn tại."}, None

    if isinstance(raw_arguments, str):
        try:
            args = json.loads(raw_arguments) if raw_arguments.strip() else {}
        except json.JSONDecodeError:
            return {"error": "Tham số JSON không hợp lệ."}, None
    elif isinstance(raw_arguments, dict):
        args = raw_arguments
    else:
        args = {}

    try:
        result = handler(args)
    except Exception as exc:
        logger.exception("Chat tool %s failed", name)
        return {"error": f"Lỗi khi chạy {name}: {exc}"}, None

    action = result.pop("_action", None) if isinstance(result, dict) else None
    return result, action

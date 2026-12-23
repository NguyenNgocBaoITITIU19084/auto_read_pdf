"""Four guard photos prove a fill (three for urea: it has no ticket). The issuer's screenshot is optional."""
from backend.app.services.fuel_photo_parser import ticket_key

ISSUERS = ("manager", "dispatcher")
ROLES = (*ISSUERS, "guard")
SLOTS = {"manager": ("ticket",), "dispatcher": ("ticket",), "guard": ("ticket", "plate", "pump", "odo")}
SLOT_OF = {"ticket": "ticket", "form": "ticket", "plate": "plate", "pump": "pump", "odometer": "odo"}


def reconcile(photos, plate_key, reports=(), full_tank=False, ticket=True):
    """`full_tank`: the guard (or the reviewer) said the tank was full before the ticket's litres ran out, so the pump
    may read less than the ticket; it still may not read more.
    `ticket`: a ticket photo and its code are required (False: compared when sent, never asked for)."""
    photos = list(photos)
    reports = list(reports)
    full_tank = bool(full_tank or any(r.get("full_tank") for r in reports))
    parties = {role: {} for role in ROLES}
    issues = set()
    guards, issued = [], []
    for photo in photos:
        role, slot = photo["role"], photo["slot"]
        if role == "driver":  # historical labels
            continue
        if role == "guard":
            guards.append(photo)
            if photo["thread_type"] != "group":
                issues.add("guard_group")
            if not photo["saved"]:
                issues.add("unsaved")
        if slot not in SLOTS.get(role, ()):
            if slot or role:
                issues.add("unassigned")
            continue
        parties[role].setdefault(slot, []).append(photo)
        if role in ISSUERS:
            issued.append(photo)

    guard = parties["guard"]
    missing = [f"guard.{slot}" for slot in SLOTS["guard"]
               if slot not in guard and (ticket or slot != "ticket")]
    if len({p["sender"] for p in guards}) > 1:
        issues.add("senders")
    values = {"ticket_no": [], "plate": [], "liters": [], "odo": []}
    allowed = []
    for slot, photos_in_slot in guard.items():
        for photo in photos_in_slot:
            for key in {"ticket": ("ticket_no", "plate", "liters"), "plate": ("plate",),
                        "pump": ("liters",), "odo": ("odo",)}[slot]:
                value = photo["read"].get(key)
                if value in ("", None):
                    continue
                if slot == "ticket" and key == "liters":
                    allowed.append(value)
                    if full_tank:
                        continue
                values[key].append(value)
    for report in reports:
        for key in values:
            if report.get(key) not in ("", None):
                values[key].append(report[key])

    def actual(slot, key):
        return next((p["read"][key] for p in guard.get(slot, []) if p["read"].get(key) not in ("", None)),
                    next((r[key] for r in reports if r.get(key) not in ("", None)), None))

    slots = {"ticket_no": "ticket", "plate": "plate", "liters": "pump", "odo": "odo"}
    figures = {key: actual(slot, key) for key, slot in slots.items()}
    for key, value in figures.items():
        if value is None and (ticket or key != "ticket_no"):
            missing.append(f"guard.{slots[key]}.{key}")
    for key, normalize in (("ticket_no", ticket_key), ("plate", plate_key),
                           ("liters", lambda v: round(float(v), 2)), ("odo", int)):
        observed = {normalize(v) for v in values[key]}
        if len(observed) > 1:
            issues.add(key)
    if full_tank and figures["liters"] is not None and any(float(figures["liters"]) > float(v) + 1.0 for v in allowed):
        issues.add("liters")
    # Requested litres can legitimately differ. Show the discrepancy for manual review.
    if any(p["read"].get("plate") and figures["plate"] and
           plate_key(p["read"]["plate"]) != plate_key(figures["plate"]) for p in issued):
        issues.add("plate")
    issuer = next((p for p in issued if p["read"].get("app_kind") == "new"), issued[0] if issued else {})
    info = issuer.get("read", {})
    sent = max((p["created_at"] for p in guards), default="")
    tickets = [*issued, *guard.get("ticket", []), *(p for p in photos if not p["role"] and p["slot"] == "ticket")]
    ticket_at = next((p["read"]["at"] for p in tickets
                      if p["read"].get("at")), "")
    if any(p.get("status") in ("queued", "reading") for p in photos):
        issues.add("reading")
    return {
        "state": "waiting" if not guards and not reports and not issues else "review" if issues or missing else "matched",
        "counts": {role: len(slots) for role, slots in parties.items()},
        "missing": missing, "issues": sorted(issues), "guard_sent_at": sent,
        "actual_liters": figures["liters"], "actual_odo": figures["odo"],
        "actual_plate": figures["plate"], "actual_ticket": figures["ticket_no"],
        "actual_at": next((p["read"]["at"] for p in guard.get("pump", []) if p["read"].get("at")), ""),
        "issued_at": ticket_at, "issued_liters": info.get("liters"),
        "ticket_liters": next(iter(allowed), next((r["ticket_liters"] for r in reports if r.get("ticket_liters")),
                                                  info.get("liters"))),
        "full_tank": full_tank,
        "issuer": issuer.get("sender_name", ""), "issuer_role": issuer.get("role", ""),
        "guard_name": guards[0]["sender_name"] if guards else "",
        "app_kind": info.get("app_kind", "unknown") if issued else "",
    }

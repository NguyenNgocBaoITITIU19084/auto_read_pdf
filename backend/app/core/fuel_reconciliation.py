"""Compare the three independent sets of fuel evidence."""
from backend.app.services.fuel_photo_parser import ticket_key

ROLES = ("manager", "driver", "guard")
SLOTS = {"manager": ("ticket",), "driver": ("ticket", "plate", "pump", "odo"),
         "guard": ("ticket", "plate", "pump", "odo")}
SLOT_OF = {"ticket": "ticket", "form": "ticket", "plate": "plate", "pump": "pump", "odometer": "odo"}


def reconcile(photos, expected_ticket, plate_key):
    parties = {role: {} for role in ROLES}
    issues = []
    senders = {role: set() for role in ROLES}
    guard_sent_at = ""
    for photo in photos:
        role, slot = photo["role"], photo["slot"]
        if not role or slot not in SLOTS[role]:
            if slot and not role and "unassigned" not in issues:
                issues.append("unassigned")
            continue
        parties[role].setdefault(slot, []).append(photo)
        senders[role].add(photo["sender"])
        if role == "guard" and photo["thread_type"] == "group":
            guard_sent_at = max(guard_sent_at, photo["created_at"])

    missing = [f"{role}.{slot}" for role, slots in SLOTS.items() for slot in slots if slot not in parties[role]]
    if parties["guard"] and any(p["thread_type"] != "group" for ps in parties["guard"].values() for p in ps):
        issues.append("guard_group")
    identities = [sender for rs in senders.values() for sender in rs]
    if any(len(rs) > 1 for rs in senders.values()) or len(identities) != len(set(identities)) or "" in identities:
        issues.append("senders")

    values = {"ticket_no": [], "plate": [], "liters": [], "odo": []}
    required = {"ticket": ("ticket_no", "plate", "liters"), "plate": ("plate",),
                "pump": ("liters",), "odo": ("odo",)}
    for role, slots in parties.items():
        for slot, items in slots.items():
            if any(not p["saved"] for p in items) and "unsaved" not in issues:
                issues.append("unsaved")
            for field in required[slot]:
                observed = [p["read"].get(field) for p in items]
                valid = [v for v in observed if v not in (None, "")]
                if not valid:
                    missing.append(f"{role}.{slot}.{field}")
                values[field].extend(valid)
            if slot == "ticket":
                values["odo"].extend(p["read"]["odo"] for p in items if p["read"].get("odo") is not None)
    for field, normalize in (("ticket_no", ticket_key), ("plate", plate_key),
                             ("liters", lambda v: round(float(v), 2)), ("odo", int)):
        observed = {normalize(v) for v in values[field]}
        if field == "ticket_no" and expected_ticket:
            observed.add(ticket_key(expected_ticket))
        if len(observed) > 1:
            issues.append(field)

    def guard_value(slot, field):
        return next((p["read"][field] for p in parties["guard"].get(slot, []) if p["read"].get(field) is not None), None)

    guard_pump = parties["guard"].get("pump", [])
    return {
        "state": "review" if issues else "waiting" if missing else "matched",
        "counts": {role: len(slots) for role, slots in parties.items()},
        "missing": missing, "issues": issues, "guard_sent_at": guard_sent_at,
        "actual_liters": guard_value("pump", "liters"), "actual_odo": guard_value("odo", "odo"),
        "actual_at": next((p["read"]["at"] for p in guard_pump if p["read"].get("at")), ""),
        "issued_at": next((p["read"]["at"] for p in parties["manager"].get("ticket", []) if p["read"].get("at")), ""),
        "issued_liters": next((p["read"]["liters"] for p in parties["manager"].get("ticket", [])
                               if p["read"].get("liters") is not None), None),
    }

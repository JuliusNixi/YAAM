"""Queue transitions. Clients own displayed entries and execute the returned provider effects."""


def followup(available=False, command=False, activeCommand=False, mail=False, linked=False):
    return available and not command and not activeCommand and (not mail or linked)


def transition(state, action, id=None, index=None, ids=None, linked=None, allowed=False, hold=True):
    ids = ids or []
    rows = list(state.get("pending") or [])
    if not all(isinstance(k, str) and k for k in rows):
        raise ValueError("Duplicate or missing queued message id.")
    active, editing, delivery = (state.get(k) for k in ("active", "editing", "delivering"))
    sending = id == delivery or id in (state.get("waiting") or ())
    paused, held = bool(rows and state.get("paused")), bool(rows and state.get("held"))
    position = rows.index(id) if id in rows else -1
    stopping = state.get("stopping") is True
    attempted = list(state.get("attempted") or [])
    ok, effect, notify, selected = True, None, True, id

    if action == "enqueue":
        if not isinstance(id, str) or not id or id == active or position != -1:
            raise ValueError("Duplicate or missing queued message id.")
        to = max(0,min(index if type(index) is int else len(rows),len(rows)))
        rows.insert(to,id)
    elif action == "take":
        ok = position >= 0 and not sending
        if ok:
            rows.pop(position)
            if editing == id:
                editing = None
    elif action == "beginEdit":
        ok = position >= 0 and not editing and not sending
        if ok:
            editing = id
    elif action == "finishEdit":
        ok = position >= 0 and editing == id
        if ok:
            editing = None
    elif action == "move":
        ok = position >= 0 and not sending
        if ok:
            rows.pop(position)
            to = max(0,min(index if type(index) is int else len(rows),len(rows)))
            rows.insert(to,id)
            notify = to != position
    elif action == "removeMany":
        removed = set(ids)
        rows = [k for k in rows if k not in removed]
        if editing in removed:
            editing = None
    elif action == "pause":
        paused = True
    elif action == "resume":
        paused = False
    elif action == "hold":
        notify = not held
        held = True
    elif action == "release":
        held = paused = False
    elif action == "stop":
        paused = True
        held = held or bool(hold and rows)
        if active and not stopping:
            effect, stopping = "abort", True
    elif action == "auto":
        notify = False
        if rows and not (delivery or paused or held or stopping):
            if not active and rows[0] != editing:
                effect, selected = "run", rows.pop(0)
                active = selected
                attempted = []
            elif active:
                selected = next((k for k in rows if k in (linked or []) and k not in attempted), None)
                if selected:
                    effect = "force"
                    attempted.append(selected)
    elif action == "force":
        ok = position >= 0 and not (sending or stopping or editing == id) and (allowed if active else not delivery)
        if ok:
            paused = False
            if delivery:
                # Another row was selected on this turn. Keep both in the
                # durable queue until each native receipt arrives.
                effect = "wait"
            elif active:
                effect, delivery = "followup", id
            else:
                effect, active = "run", rows.pop(position)
                attempted = []
    elif action == "accepted":
        if position >= 0:
            rows.pop(position)
        delivery = None
    elif action == "stopFailed":
        paused, stopping = True, False
    elif action == "deliveryUncertain":
        delivery, paused = None, True
    elif action == "deliveryEnd":
        delivery = None
    elif action == "complete":
        if active == id:
            active, stopping, attempted = None, False, []
    else:
        raise ValueError("Unknown engine method.")
    result = dict(pending=rows, editing=editing, active=active, delivering=delivery,
                  paused=bool(rows and paused), held=bool(rows and held), attempted=attempted, stopping=stopping)
    return dict(ok=ok, state=result, effect=effect, id=selected, index=position, notify=ok and notify)

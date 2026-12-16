"""Permission and question envelopes shared by the chat stream and trusted UI clients."""
import re

IDENTITY = re.compile(r"[a-fA-F0-9-]{16,80}")


def fits(value, limit):
    # The desktop's existing limits count UTF-16 units, including for emoji.
    return isinstance(value, str) and len(value) <= limit and (
        value.isascii() or len(value.encode("utf-16-le", "surrogatepass")) <= 2 * limit)


def display(value):
    if not value and not isinstance(value, (dict, list)):
        return ""
    if isinstance(value, dict):
        return "[object Object]"
    if isinstance(value, list):
        return ",".join(display(v) if v is not None else "" for v in value)
    return "true" if value is True else str(value)


def request(value=None):
    if not isinstance(value, dict) or not isinstance(value.get("id"), str) or not IDENTITY.fullmatch(value["id"]):
        return None
    if value.get("status") == "resolved":
        return dict(id=value["id"], status="resolved")
    kind = value.get("kind")
    if kind not in ("permission", "question"):
        return None
    result = dict(id=value["id"], status="pending", kind=kind)
    for key, limit in (("title", 4096), ("tool", 4096), ("detail", 2 * 1024 * 1024)):
        result[key] = display(value.get(key))
        if not fits(result[key], limit):
            return None
    if kind == "permission":
        return result
    questions = value.get("questions")
    if not isinstance(questions, list) or not 1 <= len(questions) <= 64:
        return None
    seen = set()
    result["questions"] = []
    for item in questions:
        if not isinstance(item, dict):
            return None
        identity = item.get("id")
        if not identity or not fits(identity, 1024) or identity in seen:
            return None
        seen.add(identity)
        row = dict(id=identity, header=display(item.get("header")), question=display(item.get("question")),
                   multiSelect=item.get("multiSelect") is True, options=[])
        options = item.get("options")
        options = [] if options is None else options
        if not fits(row["question"], 100000) or not isinstance(options, list) or len(options) > 256:
            return None
        for option in options:
            if not isinstance(option, dict) or not fits(option.get("label"), 10000):
                return None
            description = display(option.get("description"))
            if not fits(description, 100000):
                return None
            row["options"].append(dict(label=option["label"], description=description))
        result["questions"].append(row)
    return result


def reply(payload=None, interaction=None):
    if not isinstance(payload, dict) or payload.get("decision") not in ("allow", "deny") or not isinstance(interaction, dict):
        return None
    if not isinstance(interaction.get("id"), str) or not IDENTITY.fullmatch(interaction["id"]):
        return None
    result = dict(type="interaction_response", interactionId=interaction["id"], decision=payload["decision"], answers={})
    if interaction.get("kind") != "question" or payload["decision"] == "deny":
        return result
    answers = payload.get("answers")
    if not isinstance(answers, dict) or not isinstance(interaction.get("questions"), list) or not interaction["questions"]:
        return None
    if any(not isinstance(q, dict) or not isinstance(q.get("id"), str) for q in interaction["questions"]):
        return None
    for question in interaction["questions"]:
        values = answers.get(question["id"])
        if (not isinstance(values, list) or not 1 <= len(values) <= 256
                or not question.get("multiSelect") and len(values) != 1
                or not all(fits(v, 100000) and v.strip() for v in values)):
            return None
        result["answers"][question["id"]] = values
    return result

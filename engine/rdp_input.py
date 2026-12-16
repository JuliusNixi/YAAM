"""Translate desktop and MCP input into ordered RDP Set 1 / pointer events."""

import struct


# KeyboardEvent.code denotes physical position across layouts. Extended scan
# codes have the E0 prefix; the transport sends that as a separate flag.
SCANCODES = {
    "Escape": 0x01, "Minus": 0x0C, "Equal": 0x0D, "Backspace": 0x0E, "Tab": 0x0F,
    "BracketLeft": 0x1A, "BracketRight": 0x1B, "Enter": 0x1C, "ControlLeft": 0x1D,
    "Semicolon": 0x27, "Quote": 0x28, "Backquote": 0x29, "ShiftLeft": 0x2A,
    "Backslash": 0x2B, "Comma": 0x33, "Period": 0x34, "Slash": 0x35, "ShiftRight": 0x36,
    "NumpadMultiply": 0x37, "AltLeft": 0x38, "Space": 0x39, "CapsLock": 0x3A,
    "NumLock": 0x45, "ScrollLock": 0x46, "IntlBackslash": 0x56, "F11": 0x57, "F12": 0x58,
    "NumpadEnter": 0xE01C, "ControlRight": 0xE01D, "NumpadDivide": 0xE035,
    "PrintScreen": 0xE037, "AltRight": 0xE038, "Home": 0xE047, "ArrowUp": 0xE048,
    "PageUp": 0xE049, "ArrowLeft": 0xE04B, "ArrowRight": 0xE04D, "End": 0xE04F,
    "ArrowDown": 0xE050, "PageDown": 0xE051, "Insert": 0xE052, "Delete": 0xE053,
    "MetaLeft": 0xE05B, "MetaRight": 0xE05C, "ContextMenu": 0xE05D,
}
for row, start in (("QWERTYUIOP", 0x10), ("ASDFGHJKL", 0x1E), ("ZXCVBNM", 0x2C)):
    SCANCODES.update({f"Key{key}": start + index for index, key in enumerate(row)})
SCANCODES.update({f"Digit{key}": index for index, key in enumerate("1234567890", 2)})
SCANCODES.update({f"F{n}": 0x3A + n for n in range(1, 11)})
for index, key in enumerate(("7", "8", "9", "Subtract", "4", "5", "6", "Add", "1", "2", "3", "0", "Decimal"), 0x47):
    SCANCODES["Numpad" + key] = index

_NAMES = {name.upper(): scan for name, scan in SCANCODES.items()}
for name, canonical in {
    "CTRL": "ControlLeft", "CONTROL": "ControlLeft", "ALT": "AltLeft", "SHIFT": "ShiftLeft",
    "WIN": "MetaLeft", "META": "MetaLeft", "ESC": "Escape", "RETURN": "Enter", "DEL": "Delete",
    "LEFT": "ArrowLeft", "RIGHT": "ArrowRight", "UP": "ArrowUp", "DOWN": "ArrowDown",
}.items():
    _NAMES[name] = SCANCODES[canonical]
_NAMES.update({name[-1]: scan for name, scan in SCANCODES.items() if name.startswith(("Key", "Digit"))})


def _scan(name):
    if not isinstance(name, str) or name.upper() not in _NAMES:
        raise ValueError("Unsupported keyboard key.")
    return _NAMES[name.upper()]


def _pressed(action):
    value = action.get("pressed")
    if type(value) is not bool:
        raise ValueError("Expected a boolean pressed value.")
    return value


def input_events(actions, width, height):
    """Validate the entire request before sending its first physical event."""
    if not isinstance(actions, list) or not 1 <= len(actions) <= 64:
        raise ValueError("Send between 1 and 64 input actions.")
    events = []
    for action in actions:
        if not isinstance(action, dict):
            raise ValueError("Invalid input action.")
        kind = action.get("type")
        if kind in ("move", "button", "click"):
            x, y = action.get("x"), action.get("y")
            if type(x) is not int or type(y) is not int or not (0 <= x < width and 0 <= y < height):
                raise ValueError("Pointer coordinates are outside the desktop.")
            button = action.get("button", "left")
            if button not in ("left", "right"):
                raise ValueError("Unknown pointer button.")
            # A click can come directly from a screenshot, without a prior
            # move. Position the remote cursor before the button transition.
            move = ("mouse", "hover", x, y, False)
            if not events or events[-1] != move:
                events.append(move)
            if kind != "move":
                states = (True, False) if kind == "click" else (_pressed(action),)
                events.extend(("mouse", button, x, y, state) for state in states)
        elif kind == "key":
            events.append(("scan", _scan(action.get("code")), _pressed(action)))
        elif kind == "keys":
            keys = action.get("keys")
            if not isinstance(keys, list) or not 1 <= len(keys) <= 8:
                raise ValueError("A key chord accepts between 1 and 8 keys.")
            scans = list(map(_scan, keys))
            events.extend(("scan", scan, True) for scan in scans)
            events.extend(("scan", scan, False) for scan in reversed(scans))
        elif kind == "text":
            value = action.get("text")
            if not isinstance(value, str) or not 1 <= len(value) <= 1024:
                raise ValueError("Send between 1 and 1024 characters.")
            for (unit,) in struct.iter_unpack("<H", value.encode("utf-16-le")):
                events.extend((("unicode", unit, True), ("unicode", unit, False)))
        else:
            raise ValueError("Unsupported RDP input action.")
        if len(events) > 4096:
            raise ValueError("Input batch is too large.")
    return events

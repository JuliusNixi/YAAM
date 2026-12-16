"""Transient native failure detection shared by the provider adapters.

A native CLI reports its transport or backend failures as prose: a gRPC status
name, an HTTP status, a network error. Only failures that a later attempt can
plausibly overcome are transient; anything that names a credential, permission,
quota or invalid request is settled and must reach the user at once.
"""
import json
import re

# Settled failures win over any transient wording in the same text.
_SETTLED = re.compile(r"""
    \bunauthenticated\b | \bpermission[_ ]denied\b | \binvalid[_ ]argument\b | \bnot[_ ]found\b
  | \bfailed[_ ]precondition\b | \bunimplemented\b | \bout[_ ]of[_ ]range\b
  | (?:\bcode|\bstatus|\bHTTP(?:/\d(?:\.\d)?)?|\berror)\s*[:=]?\s*(?:400|401|403|404|405|409|410|412|413|422)\b
  | \bnot\s+logged\s+in\b | \bauthentication\s+required\b | \bnot\s+authenticated\b | \bsign[- ]in\s+required\b
  | \bineligible\b | \bquota\b | \bbilling\b | \binvalid_grant\b | \bexpired\b
""", re.IGNORECASE | re.VERBOSE)

_TRANSIENT = re.compile(r"""
    \bunavailable\b | \bdeadline[_ ]exceeded\b | \bresource[_ ]exhausted\b
  | \bINTERNAL\b | \bcode\s*=\s*Internal\b
  | (?:\bcode|\bstatus|\bHTTP(?:/\d(?:\.\d)?)?|\berror)\s*[:=]?\s*(?:429|500|502|503|504)\b
  | \bbad\s+gateway\b | \bgateway\s+time-?out\b | \btoo\s+many\s+requests\b | \brate[- ]?limit
  | \boverloaded\b | \btry\s+again\s+later\b | \bplease\s+try\s+again\b
  | \bnetwork\s+(?:issue|error|problem|failure)\b
  | \bconnection\s+(?:refused|reset|closed|timed\s+out)\b | \bno\s+such\s+host\b | \bnetwork\s+is\s+unreachable\b
  | \btls\s+handshake\s+time-?out\b | \bi/o\s+time-?out\b | \btimed\s+out\b | \btimeout\b
  | \bunexpected\s+EOF\b | \btransport\s+is\s+closing\b | \bserver\s+closed\b | \bstream\s+terminated\b
  | \bunable\s+to\s+verify\s+account\s+eligibility\b
""", re.VERBOSE)
_TRANSIENT_WORDS = re.compile(_TRANSIENT.pattern.replace(r"\bINTERNAL\b | \bcode\s*=\s*Internal\b", "(?!x)x"),
                              re.IGNORECASE | re.VERBOSE)

# The Antigravity CLI ends a headless run that a model API failure terminated
# with one structured stderr line; its retryability verdict is authoritative
# when it says a later attempt may succeed.
_NATIVE_REPORT = re.compile(r"^[ \t]*AGY_ERROR:[ \t]*(\{.*\})[ \t]*$", re.MULTILINE)


def native_error_report(text):
    """The last structured ``AGY_ERROR: {...}`` report inside *text*, or ``{}``."""
    report = {}
    for match in _NATIVE_REPORT.finditer(str(text or "")):
        try:
            value = json.loads(match.group(1))
        except ValueError:
            continue
        if isinstance(value, dict):
            report = value
    return report


def transient_failure(text, report=None):
    """True when *text* describes a failure that repeating the request may fix.

    *report* is a structured native verdict read elsewhere (the CLI's stderr);
    without it, a report inside *text* itself counts.
    """
    text = str(text or "")
    if not text.strip() or _SETTLED.search(text):
        return False
    report = report if isinstance(report, dict) and report else native_error_report(text)
    if report.get("retryable") is True:
        return True
    # The gRPC INTERNAL status is retried like the transport; a lowercase
    # "internal error" is a program failure, not a backend hiccup.
    return bool(_TRANSIENT_WORDS.search(text) or re.search(r"\bINTERNAL\b|\bcode\s*=\s*Internal\b", text))

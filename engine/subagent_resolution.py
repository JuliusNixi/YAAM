"""Reject a failure report presented as a completed assignment.

This is a conservative consistency check, not verification of the work itself.
The parent still owns that verification. Keep the rules in sync with
resolutionSummaryAllowed in chat-context.js; shared regression cases test both.
"""
import re
import unicodedata


RESOLUTION_ERROR = (
    "The assignment is still unresolved: a failure, cancellation or required "
    "restart is not a completed task. Keep the child failed/waiting and explain "
    "the blocker, or continue the same native child when supported. Do not spawn "
    "a replacement or create a global chat. Resolve only after verifying the "
    "assignment, explaining verified completion elsewhere, or explaining why "
    "the assignment is no longer needed."
)
_PENDING = re.compile(
    r"\b(?:necessari[oa]|occorre|bisogna|serve|devo|deve)\s+"
    r"(?:ancora\s+)?(?:riavviare|riprovare|riprendere|completare)"
    r"(?:\s+(?:il|lo|questo|quel)\s+(?:subagente|figlio|incarico|compito|lavoro))?\s*$"
    r"|\b(?:restart|retry|resumption)\s+(?:(?:is|still)\s+)*(?:required|needed|necessary)\s*$"
    r"|\b(?:task|assignment|work|incarico|compito|lavoro)\s+"
    r"(?:(?:is|e|remains|rimane|resta|still|ancora)\s+)*"
    r"(?:unresolved|unfinished|incomplete|unverified|non\s+(?:completato|risolto|verificato))\b"
    r"|\b(?:incarico|compito|lavoro)\s+(?:ancora\s+)?da\s+(?:completare|svolgere|verificare)\b"
)
_FAILURE = re.compile(
    r"\b(?:fallit[oaie]|failed|failure|cancellat[oaie]|annullat[oaie]|cancelled|canceled|interrott[oaie]|interrupted|"
    r"crash|discarded|nessun[oa]?\s+(?:passo|lavoro|risultato|comando)|"
    r"no\s+(?:work|steps?|result)|non\s+(?:completato|risolto)|mai\s+avviato|"
    r"non\s+(?:e\s+)?(?:partito|avviato)|never\s+started)\b"
)
_CLOSURE = re.compile(
    r"\b(?:verificat[oaie]|controllat[oaie]|completat[oaie]|conclus[oaie]|risolt[oaie]|"
    r"svolt[oaie]|superat[oaie]|passat[oaie]|verified|checked|completed|fulfilled|resolved|fixed|passed|passes)\b"
)
_NEGATIVE = re.compile(r"\b(?:non|not|never|no|none|nessun[oa]?|senza|without)\b")
_NATIVE_RECEIPT = re.compile(r"\bthe\s+tool\s+had\s+already\s+completed\b")
_DIAGNOSTIC_REVIEW = re.compile(
    r"\b(?:errore|error|failure|cancellazione|cancellation|diagnostic[oaie]?|diagnostica|"
    r"transcript|cronologia|log|stato|status|read_subagent|get_subagent_summaries|agent_id)\b"
)
_WORK_EVIDENCE = re.compile(
    r"\b(?:task|assignment|work|incarico|compito|lavoro|risultat[oi]|results?|tests?|fix|parser|"
    r"timestamps?|attesa|wait|steps?|pass[oi])\b"
)
_ABSENT_EVIDENCE = re.compile(
    r"\b(?:missing|absent|mancant[ei]|assent[ei]|vuot[oa]|empty|none|nessun[oa]?)\b"
    r"|\b(?:task|assignment|work|incarico|compito|lavoro)\b[^.!?;\n]{0,60}?"
    r"\b(?:non|not|never)\s+(?:(?:e|stato|risulta|was|been|yet)\s+)*"
    r"(?:completat[oa]|risolt[oa]|svolt[oa]|eseguit[oa]|completed|resolved|done|executed|performed)\b"
)
_VERIFICATION = re.compile(r"\b(?:verificat[oaie]|controllat[oaie]|verified|checked)\b")
_WORK_OUTCOME = re.compile(
    r"\b(?:risultat[oi]|results?|tests?|fix|parser|timestamps?|attesa|wait|"
    r"completat[oaie]|conclus[oaie]|risolt[oaie]|svolt[oaie]|superat[oaie]|passat[oaie]|"
    r"completed|fulfilled|resolved|fixed|passed|passes)\b"
)
_UNNEEDED = re.compile(
    r"\b(?:task|assignment|incarico|compito|lavoro|assegnazione|attivita|verifica)\b[^.!?;\n]{0,100}?"
    r"(?:non\s+(?:e\s+)?piu\s+necessari[oa]|no\s+longer\s+(?:needed|necessary|required))\b"
    r"|\b(?:task|assignment|incarico|compito|lavoro)\s+"
    r"(?:(?:is|was|has\s+been|e|e\s+stato|stato)\s+)?"
    r"(?:annullato\s+dall.utente|cancelled\s+by\s+the\s+user|canceled\s+by\s+the\s+user)\b"
    r"|\b(?:utente\s+ha\s+annullato|user\s+cancelled|user\s+canceled)\s+"
    r"(?:l.incarico|il\s+compito|il\s+lavoro|the\s+task|the\s+assignment)\b"
)


def incomplete_terminal(output):
    tail = " ".join(output.strip().splitlines()[-3:]).lower() if isinstance(output, str) else ""
    return bool(re.search(r"\b(?:necessito di|sequenza non completata|(?:incarico|compito|lavoro|task|assignment) "
                          r"(?:non completat[oa]|incomplet[oa]|unfinished|incomplete|unresolved))\b", tail))


def resolution_evidence_allowed(summary, record):
    """Compare the parent's verification with the last native result or an outstanding need."""
    pending = record.get("permissionRequest")
    terminal = record.get("terminalAnswer") if record.get("nativeStatus") in ("complete", "completed") else ""
    output = terminal or record.get("answerText") or record.get("output") or record.get("result") or ""
    if not (incomplete_terminal(output) or isinstance(pending, dict) and incomplete_terminal(pending.get("message"))):
        return True
    text = "".join(char for char in unicodedata.normalize("NFKD", summary)
                   if not unicodedata.combining(char)).lower()
    return bool(_UNNEEDED.search(text) or re.search(r"\b(?:elsewhere|altrove|dal padre|da me|in altro modo|"
                                                  r"in altra sede|by the parent|by me)\b", text))


def resolution_summary_allowed(summary):
    if not isinstance(summary, str) or not summary.strip():
        return False
    text = "".join(char for char in unicodedata.normalize("NFKD", summary)
                   if not unicodedata.combining(char)).lower().replace("’", "'")
    clauses = re.split(r"[.!?;\n]", text)
    for clause in clauses:
        pending = _PENDING.search(clause)
        if pending and not _NEGATIVE.search(clause[:pending.start()]):
            return False
    if not _FAILURE.search(text):
        return True
    if _UNNEEDED.search(text):
        return True
    # A negative result such as 'Nessun passo completato' is not an affirmative
    # closure. A later clause may explain the parent's verified work elsewhere.
    for clause in re.split(r"[.!?;,\n]|\b(?:ma|but|however|pero)\b", text):
        # Qwen's discarded-output receipt describes a tool invocation ending,
        # not successful completion of the delegated assignment.
        if _NATIVE_RECEIPT.search(clause):
            continue
        # Reading a failed child's transcript/status verifies the diagnosis,
        # not the assignment. A check must identify affirmative work evidence;
        # 'verified that no steps were executed' is also a negative result.
        if _ABSENT_EVIDENCE.search(clause):
            continue
        if _DIAGNOSTIC_REVIEW.search(clause) and not _WORK_EVIDENCE.search(clause):
            continue
        for closing in _CLOSURE.finditer(clause):
            if _VERIFICATION.fullmatch(closing.group()) and not _WORK_EVIDENCE.search(clause):
                continue
            if (_VERIFICATION.fullmatch(closing.group()) and _DIAGNOSTIC_REVIEW.search(clause)
                    and not _WORK_OUTCOME.search(clause)):
                continue
            if not _NEGATIVE.search(clause[:closing.start()]):
                return True
    return False

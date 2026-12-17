"""Real Codex parent checkpoint test, including the pre-existing child's control.

Creates one isolated app-server and one native child. Replaces the parent's
context twice through the unmodified production NativeContextControl, verifies
exact persisted inputs and model recall, then follows up the original child.
Uses the shared diagnostic harness; no provider replies are mocked.
"""
from smoke_codex_child_context import main


if __name__ == "__main__":
    raise SystemExit(main(target="parent"))

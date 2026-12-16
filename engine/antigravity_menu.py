"""Interactive entries observed in agy 1.5.23's /help > commands.

The print JSON menu omits these entries. Keep their terminal help text
separate from operations the one-shot adapter can actually perform.
"""

# Canonical spelling, aliases, and the native menu description.
INTERACTIVE_MENU = {
    "add-dir": ((), "Add a directory to the workspace"),
    "artifact": ((), "View and review artifacts"),
    "btw": ((), "Ask a side question without interrupting the current task"),
    "clear": (("new",), "Clear conversation and start a new one"),
    "codesearch": (("cs", "search"), "Search code in the workspace (usage: /codesearch <query>)"),
    "context": ((), "Visualize current context usage"),
    "copy": ((), "Copy the last planner response to the clipboard, the n-th with '/copy n', or the /btw answer with '/copy btw'"),
    "diff": ((), "View uncommitted changes and per-turn diffs"),
    "exit": (("quit",), "Exit the CLI"),
    "feedback": ((), "Submit qualitative feedback to improve the agent"),
    "fork": (("branch",), "Create a branch of the current conversation at this point, optionally specifying a project ID to fork into"),
    "keybindings": ((), "Set custom keybindings"),
    "logout": ((), "Log out"),
    "open": ((), "Open a file or view opened/edited files"),
    "projects": ((), "Create and edit projects"),
    "rename": ((), "Rename the current conversation"),
    "resume": (("switch", "conversation"), "Browse and resume past conversations"),
    "rewind": (("undo",), "Rewind conversation to a previous message"),
    "statusline": ((), "Toggle the statusline"),
    "tasks": ((), "View background tasks"),
    "thinking": ((), "Toggle streaming the model's full thinking in the transcript"),
    "title": ((), "Toggle custom terminal window title"),
    "goal": ((), "Run until the specified goal is completely finished."),
    "compact": ((), "Compact the conversation now (summarize history to free up the context window)."),
    "schedule": ((), "Run an instruction on a recurring schedule or as a one-time timer."),
    "browser": ((), "Invoke a browser agent for web tasks."),
    "plan": ((), "Plan carefully before executing a task."),
    "grill-me": ((), "Interview me to align on a plan."),
    "learn": ((), "Reflect on recent successes or corrections to capture reusable skills or rules."),
    "agy-customizations": ((), "Comprehensive guide and reference for the Antigravity Customization System. "
                           "Use to explain how customizations work, their loading priority, discovery mechanisms, "
                           "and to guide the creation of skills, rules, plugins, hooks, ..."),
    "antigravity-guide": ((), "Provides a comprehensive guide, quick reference, and sitemap for Google Antigravity (AGY), "
                          "including the Antigravity CLI (agy), Antigravity 2.0, Antigravity IDE, Python SDK, slash "
                          "commands, keybindings, and customizations ..."),
    "run-workflow": ((), "How to write and run a dynamic workflow script with the `run_workflow` tool: a Python "
                     "script that orchestrates many agents with `agent`, `parallel`, `pipeline`, and `phase`. "
                     "Use when a task splits into many independent or ..."),
    "swarm": ((), "(Preview & Quota Heavy) Run a swarm: several agents working in parallel on one task, each "
               "in its own conversation, collaborating through a shared message board. Use when the work splits "
               "into pieces that can be done at the ..."),
}

MODEL_TURN = frozenset({
    "btw", "goal", "schedule", "browser", "plan", "grill-me", "learn",
    "agy-customizations", "antigravity-guide", "run-workflow", "swarm",
})

# These report commands have a TUI help row but no top-level CLI subcommand.
REPORT_MENU_HELP = {
    "config": (("settings",), "Open settings panel"),
    "effort": ((), "Set the reasoning effort"),
    "hooks": ((), "Manage hook configurations for tool events"),
    "model": ((), "Set a model, or run a single prompt on another model"),
    "permissions": ((), "Manage tool permissions"),
    "skills": ((), "List available skills"),
}

# The native changelog documents these account-specific features. The Gemini
# API-key TUI omits them from its own help panel.
ACCOUNT_MENU = {
    "voice": "Voice dictation requires a supported account and the interactive terminal.",
    "record": "Voice recording requires a supported account and the interactive terminal.",
    "credits": "The credits panel shows Google account credits. Gemini API keys do not use AI credits.",
}


def menu_help(name):
    if name in ACCOUNT_MENU:
        return "Antigravity CLI · changelog\n/" + name + "  " + ACCOUNT_MENU[name] + "\n"
    aliases, description = (INTERACTIVE_MENU.get(name) or REPORT_MENU_HELP[name])
    label = "/" + name + (" (" + ", ".join(aliases) + ")" if aliases else "")
    return "Antigravity CLI 1.5.23 · /help · commands\n" + label + "  " + description + "\n"

# Root CLI subcommands for which the slash adapter can display native help.
TERMINAL_CLI = {
    "acp": "Starting the ACP stdio server requires a protocol client.",
    "install": "Installation changes the user's shell configuration and paths.",
    "mic-serve": "Serving a microphone requires a long-running audio server.",
    "update": "Updating changes the installed CLI binary.",
}


def operation_limit(name):
    if name in ACCOUNT_MENU:
        return ACCOUNT_MENU[name]
    if name in TERMINAL_CLI:
        return TERMINAL_CLI[name] + " YAAM only exposes the native --help for this subcommand."
    if name == "clear":
        return "Each print run already starts fresh. /clear requires a live conversation to clear."
    if name == "compact":
        return "Send /compact to the active Antigravity conversation to create a native checkpoint."
    if name == "resume":
        return "/resume requires the native conversation picker. A print report cannot switch the current session."
    if name == "plan":
        return "/plan starts a model turn. The YAAM slash adapter cannot apply it to the active chat or switch its permission mode."
    if name in MODEL_TURN:
        return "/" + name + " requires a scoped agent turn. The YAAM slash adapter only executes reports."
    return "/" + name + " requires the native interactive session. A one-shot YAAM report cannot perform this action."

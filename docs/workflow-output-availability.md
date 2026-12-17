# Output availability

Python determines which outputs are available before each consuming module.
All output selectors use this shared analysis: Write, Print, asynchronous Print,
Compute expression, and Dynamic agent role and color.

A selectable producer must be connected to Start and must finish before the
consumer can start. A module cannot use its own output, outputs of later or
disconnected modules, ambiguous output identifiers, or outputs from a sibling
parallel branch before a Merge synchronizes the branches. After a valid Merge,
outputs from all completed incoming branches are available. Cyclic flows are
invalid.

Changing connections refreshes the selectors. A stored reference that becomes
unavailable is not added back as a selectable option.

## Creation

Print requires its output immediately. Its creation dialog uses the same output
dropdown as settings: unique Color, Boolean, Number, Text, Compute and LLM agent
outputs already on the canvas. Confirming places the node without splicing a
connection. Settings, validation and execution then keep only producers that
finish before Print.

Compute expression still selects an existing flow connection first. Python
evaluates a prospective module inserted in that connection and returns only the
numeric outputs available there. Confirming creates the configured node and
splits the selected connection into two connections, preserving the original
flow.

## Execution and drafts

The same rule applies to references typed in free text, including prompts,
commands, Text/Number/Boolean/Color inputs, paths and expression operands. Python
validates them before starting a workflow, before providers or tools run.
Execution also checks that referenced producers have completed in the current
run and that their output is present, so an old output file cannot make an
otherwise unavailable dependency usable.

Draft projects can retain disconnected modules while being edited. Structural
validation still applies when saving/loading; full dependency validation is
mandatory when executing. Standalone tests cannot consume outputs that have not
been produced in their execution.

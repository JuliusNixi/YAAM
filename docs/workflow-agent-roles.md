# Agent roles

Agent settings retain the predefined roles and append **Custom** and **Dynamic**
(**Personalizzato** and **Dinamico** in Italian).

The canvas always displays the agent name entered at creation or in settings.
All roles are represented only by the border color; role strings never replace
the agent name or appear as extra labels on the canvas.

## Custom

Enter a role of 1–50 characters and choose its color with the color picker.
The role is plain text: output references, line breaks and control characters
are not allowed. Python validates the settings before they are saved.
The canvas applies this border color immediately while keeping the agent name.

## Dynamic

Both settings are mandatory dropdowns:

- **Role output** lists only outputs of **Text** modules guaranteed to complete before this agent.
- **Color output** lists only outputs of **Color** modules guaranteed to complete before this agent.

There is no empty option or free text input. At least one module of each type
must precede the agent in the connected flow. Menus refresh when connections change. Python rejects missing, ambiguous or incorrectly typed references,
and workflow validation requires their producers to run before the agent.

Until execution resolves these values, the canvas keeps the agent name with a
light red border. When the agent starts, Python reads the role and color from the
same output snapshot and the canvas applies the resolved border color. Invalid
values stop execution before calling the provider: the resolved role must be
plain text of 1–50 characters, and the color must follow the Color module's
RGB or hexadecimal syntax. To resolve a Dynamic role,
run the workflow; an isolated agent test has no preceding module outputs.

Resolved appearance is saved in the execution JSON together with the input
configuration and resolution timestamp. It does not replace the saved dropdown
references. The canvas can restore the latest appearance whose configuration
matches the agent's current settings.

## Identifiers and prompts

The agent name remains the node identifier and visible label, independent of
the role. Existing edges and `{{AgentName_out}}` references use that name.

For Custom and Dynamic, the saved preamble contains only the editable body.
When execution binds inputs, Python substitutes body references once, then
adds the managed name and resolved role prefixes according to the existing
**Include name** and **Include role** checkboxes. Predefined roles retain their
existing preamble format.

# Create an agent

**Add → LLM Agent** opens one dialog containing the agent's name, provider,
model and effort. All four fields are required before the node can be created.

Provider choices come from the application's connected CLI providers. Models
and effort levels come from that provider's existing CLI catalog. Changing the
model updates its available effort levels. Missing options or a catalog error
keep creation disabled; **Retry** reloads the catalog.

Python's `agent-config` command validates the name, uniqueness, connected
provider, model and effort before the renderer creates the node. Electron
supplies the trusted connection list and CLI catalog. A canceled or superseded
request cannot create an agent after the dialog closes or changes.

The new node immediately stores its provider, model and effort with the rest of
the workflow. Existing projects remain loadable, including older agents that
were saved before choosing these settings.

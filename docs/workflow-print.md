# Print module and `YAAM_print`

On the workflow canvas, right-click and choose **Add → Actions → Print** (**Aggiungi → Azioni → Stampa** in Italian). A dialog requires the same **Output to print** dropdown as the module settings. Python lists unique outputs from Color, Boolean, Number, Text, Compute expression and LLM agent modules that already exist on the canvas. Confirming places Print at the click position without splicing a connection; canceling leaves the canvas unchanged. Creation reports an error if none of those module types exist.

The output can be changed in the module settings, where an empty choice cannot be saved. The Python engine supplies the available references and validates every selection through `print-config`, including that the selected producer must have completed before Print in the connected flow. These rules also apply to workflow validation and execution, so editing JSON or bypassing the designer cannot save structurally invalid Print settings or execute unsafe dependencies. Drafts may retain references while reconnecting modules, but cannot execute until the flow is valid. An output whose *value* is empty, zero or false remains valid; the required field is its reference.

The dropdown supports these output reference families, restricted to available preceding producers: LLM agent output (including mixed transcript content), Text, Number, Boolean, Color and Compute expression. Shell, Evaluate and Open outputs are not offered. Print has no output reference or destination file of its own. Its saved settings contain `type: "print"`, `name`, `x`, `y`, `source`, and `asyncPrint`.

**Async print** (**Stampa asincrona**) is a second settings dropdown containing `false`, `true` and available preceding output references of Boolean modules. It defaults to `false`, including for projects saved before the setting existed. There is no empty option. A Boolean producer must already precede Print to appear in the selector. The Python engine validates this selector and resolves it from the same output snapshot as the message; only a canonical Boolean output of `true` or `false` is accepted. The selector and its references persist on save and follow copied Boolean producers when copied together.

Print is executed only within a workflow. **Test Execution** is disabled for this module, and the Python engine rejects attempts to run it as a standalone node, including through the CLI.

With `asyncPrint: "false"`, the Python workflow engine snapshots the selected output and calls `engine.print_message.print_message_dialog(message)`. It waits while the message window is open; **OK** continues execution. Closing the window cancels the workflow, including other active branches.

With `asyncPrint: "true"`, or a selected Boolean output that evaluates to `true`, Print opens the same window and continues once the window reports that it is ready, without waiting for **OK**. The window remains open after normal workflow completion. **OK** or the window close button dismisses only that asynchronous window. Stopping an active workflow also terminates its asynchronous windows. A window startup failure or startup timeout is reported as an execution error in either mode.

Scalar outputs (text, numbers, booleans, paths, shell streams) are shown as text, with line breaks, whitespace and Unicode preserved. LLM agent output uses the shared Python transcript parser (`engine.transcript`): reasoning, tool calls and the final answer are split the same way as in Chat, then rendered with the Chat Markdown renderer inside the Print window. The window scrolls long content and always keeps OK visible. It does not execute unsandboxed HTML from the payload. Open file streams containing UTF-8 text are shown as text; binary streams are represented in full as Base64 under a `Base64:` heading. File-path outputs display the path, without reading that path as another file.

The Print source dropdown colors each output family to match its settings reference, including LLM agent tags (`{{Name_out}}`) which use the cyan of the agent output reference.

`YAAM_print(message)` is an ordinary, optional MCP tool in the Knowledge Base catalog, under server `YAAM`. It can be selected or deselected like the other ordinary tools and is available through the existing OpenAI, Claude and Grok CLI integration. The tool retains its blocking behavior, invoking the same synchronous Python function as the workflow module and returning `acknowledged: true` after OK or `cancelled: true` after dismissal. It is not one of the locked system MCP tools.

The window uses pywebview and the shared CSS of `YAAM_ask_user`. The canvas and Add menu use a [monitor icon from Icons8](https://icons8.com/icon/39210/monitor), downloaded as `src/assets/icons/print.png` from `https://img.icons8.com/ios/100/monitor.png` to indicate display on screen.

## Offline validation

```sh
npm run build:css
node --test tests/workflow-print.test.js tests/kb-catalog.test.js
engine/.venv/bin/python -m unittest discover -s tests -p 'test_print_*.py'
node_modules/.bin/electron tests/workflow-print.electron.cjs
```

Tests use temporary projects and mocked provider/GUI bridges. They cover output binding, persistence, workflow validation, acknowledgment and cancellation, MCP selection/injection and the actual canvas interface without making provider requests or changing user projects.

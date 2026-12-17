# Compute expression

On the canvas, choose **Add → Actions → Compute expression** (**Aggiungi → Azioni → Calcola espressione** in Italian). Creation opens a dialog to choose the existing connection where the module will be inserted, followed by **Left value**, **Operator** and **Right value**. Every field is required and each dropdown has no empty option. Canceling does not create a module. The same selectors are available in the module settings.

Both operands must reference outputs from **Number** or another **Compute expression** module. Creation is unavailable until a connection has an available preceding numeric producer. Only numeric outputs guaranteed to precede the selected connection, or the existing module during editing, appear in the operand menus. Confirming creation splits that connection around the new module. Text, Boolean, Color, LLM, Evaluate, file and Shell outputs are excluded, even if their contents look like numbers. Both operands may use the same reference. A module cannot reference its own output.

The operators are `+`, `-`, `*`, `/`, `^` (exponentiation) and `%` (modulo). Modulo supports decimal operands and follows Python's convention: a nonzero remainder has the sign of the divisor (`7 % 3 = 1`, `-7 % 3 = 2`, `7.5 % 2 = 1.5`). Each Compute module publishes a numeric reference such as `{{compute_1_out}}`, so calculations can be chained. Producers must precede consumers in the connected flow, and sibling parallel outputs are available only after their Merge. Python also validates graph dependencies before workflow execution.

For example, Number outputs `3,14` and `2` can feed a multiplication whose output is `6.28`. A second Compute can then use that output and the same `2` with `^`, producing `39.4384`. Compute results are also available to Text, Evaluate, Print and other modules through the shared output reference system.

Python owns the selectors and their validation through `compute-config`, which is shared by creation, settings, project validation and execution. Electron only transports the request and displays the result. Saved nodes contain `type: "compute"`, `name`, `x`, `y`, `computeIndex`, `left`, `operator` and `right`. Invalid, missing or nonnumeric references cannot be saved, including when editing project JSON directly.

Execution uses finite floating-point arithmetic without `eval` or dynamically executed expressions. Outputs use a decimal point and JSON numeric notation. Division or modulo by zero, complex results and overflow cause explicit execution errors. Compute runs within workflows; **Test Execution** remains visible and disabled, since its inputs come from workflow outputs.

The icon is the [Icons8 calculator](https://icons8.com/icon/11645/calculator), stored in `src/assets/icons/compute.png` from `https://img.icons8.com/ios/100/calculator.png`.

## Offline verification

```sh
node --test tests/workflow-compute.test.js tests/compute-config-bridge.test.js
python3 -m unittest tests.test_compute_config tests.test_compute_node -v
npm run build:css
node_modules/.bin/electron tests/workflow-compute.electron.cjs
```

Tests use temporary workflows and mocked GUI/provider bridges, covering chained calculations, required selectors, serialization, execution errors, reference binding and the actual canvas interface.

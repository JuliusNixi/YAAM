# Boolean

Choose **Add → Data → Boolean** on the canvas (**Aggiungi → Dati → Booleano** in Italian). Like Text and Number, the module can be created and saved with an empty input. Its settings accept a string or references to outputs from other modules, for example `{{text_1_out}}` or `{{boolean_1_out}}`.

The Python engine resolves the input references first, then converts the resulting string using these exact values:

| Result | Accepted strings |
| --- | --- |
| `true` | `y`, `Y`, `yes`, `YES`, `Yes`, `t`, `T`, `true`, `TRUE`, `True` |
| `false` | `n`, `N`, `no`, `NO`, `No`, `f`, `F`, `false`, `FALSE`, `False` |

All other strings cause an execution error, including an empty string, numeric `1`/`0`, additional whitespace and other capitalization patterns. The parser returns a Python boolean; the shared output system publishes its canonical JSON text, `true` or `false`. Saving an empty module remains valid, but executing it fails.

The module publishes `{{boolean_N_out}}` and stores `type: "boolean"`, `name`, `x`, `y`, `value` and a unique positive `booleanIndex`. References retain their identity when a module is renamed and follow copied producers when copied together. Boolean outputs can feed other Boolean modules, templates, Evaluate, Print and Write. They are excluded from Compute expression's numeric-only selectors.

Boolean references use fuchsia (`#d946ef`) in the settings, inline highlights and output dropdowns. **Test Execution** is visible but disabled. Python also rejects standalone execution through the CLI; the module executes as part of a workflow.

The canvas and menu use the [Icons8 Switches icon](https://icons8.com/icon/41256/switches), stored in `src/assets/icons/boolean.png` from `https://img.icons8.com/ios/100/switches.png`.

## Offline verification

```sh
python3 -m unittest discover -s tests -p 'test_boolean*.py'
node --test tests/workflow-boolean.test.js
npm run build:css
node_modules/.bin/electron tests/workflow-boolean.electron.cjs
```

Tests use temporary workflows and isolated GUI fixtures, covering conversion, execution failures, reference binding, persistence, cloning and the disabled standalone test command.

# Color

Choose **Add → Data → Color** on the canvas (**Aggiungi → Dati → Colore** in Italian). Like Number and Boolean, Color can be created and saved with empty input. Its settings contain one string input, an output reference and the accepted formats. The input supports all workflow output references; Python substitutes them before validating the resulting color.

Accepted formats:

- `rgb(r, g, b)`: three integer channels from 0 to 255. Spaces around the channels and commas are optional, and `RGB` is also accepted. For example, `rgb(255,0,128)` and `rgb(255, 0, 128)` are valid.
- Hexadecimal `#RGB`, `#RGBA`, `#RRGGBB` or `#RRGGBBAA`, with case-insensitive hexadecimal digits. For example, `#f80`, `#Ff8800` and `#FF880080` are valid.

Surrounding whitespace is allowed. Other values cause an execution error, including empty input, named colors, missing `#`, malformed hexadecimal strings, RGB channels outside 0–255, fractional or percentage channels, and `rgba(...)`.

Validation does not normalize the output: the original resolved string is preserved, including whitespace, capitalization and RGB/hexadecimal notation. A Print module displays that exact string, rather than a swatch or converted value.

The Python engine owns parsing, schema validation, output references and execution. Saved nodes contain `type: "color"`, `name`, `x`, `y`, `value` and a unique integer `colorIndex` from 1 to 999999999. Each module publishes `{{color_N_out}}`. References survive renaming and follow copied producers when copied together. Color outputs are available to templates, other Color modules, Print and Write. They are excluded from Compute expression's numeric operands and Print's Boolean-only asynchronous selector.

Color references use orange (`#f97316`) in settings, inline highlights and output dropdowns. The module reuses the existing paint icon. **Test Execution** is visible but disabled; the Python CLI also rejects standalone execution.

## Offline verification

```sh
engine/.venv/bin/python -m unittest tests.test_color_node -v
node --test tests/workflow-color.test.js
npm run build:css
node_modules/.bin/electron tests/workflow-color.electron.cjs
```

Tests use temporary workflows and isolated UI fixtures, without provider requests or changes to user projects.

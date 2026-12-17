"""Chat fences must produce styled tokens while keeping the copied source intact."""
import unittest
from html import escape
from pathlib import Path
from xml.etree import ElementTree

from engine.rendering import render_output


# Fence labels (including aliases), source, and a representative highlighted token.
CASES = (
    ("C h", "int main(void) { return 0; }", "keyword", "return"),
    ("C++ cpp cxx", "template<class T> T twice(T x) { return x + x; }", "keyword", "template"),
    ("Java", "public class Hello { }", "keyword", "public"),
    ("C# csharp cs", "public record Point(int X);", "keyword", "public"),
    ("JavaScript js jsx", "const square = x => x * x;", "keyword", "const"),
    ("TypeScript ts tsx", "interface Point { x: number }", "keyword", "interface"),
    ("Python py", "def square(x):\n    return x ** 2", "keyword", "def"),
    ("R", "f <- function(x) x + 1", "keyword", "function"),
    ("SQL", "SELECT name FROM books WHERE id = 1;", "keyword", "SELECT"),
    ("VisualBasic vb vbnet vb.net visual-basic", "Public Sub Main()\n    Dim count As Integer = 2\nEnd Sub", "keyword", "Public"),
    ("Go golang", "package main\nfunc main() {}", "keyword", "package"),
    ("Rust rs", "fn main() { let x = 1; }", "keyword", "fn"),
    ("YAML yml", "title: \"<sample>\"", "attr", "title:"),
    ("HTML", "<p title=\"test\">A &amp; B</p>", "name", "p"),
    ("CSS", "body { color: red; }", "selector-tag", "body"),
    ("CSS", ".card { color: red; }", "selector-class", ".card"),
    ("CSS", "#title { color: red; }", "attribute", "color"),
    ("XML", "<item id=\"1\">A &amp; B</item>", "name", "item"),
    ("Haskell hs", "module Main where\nmain = pure ()", "keyword", "module"),
    ("Scala", "object Hello { val n = 42 }", "keyword", "object"),
    ("PHP", "<?php function greet() { return \"ciao\"; }", "keyword", "function"),
    ("Kotlin kt", "fun main() { val n = 42 }", "keyword", "fun"),
    ("Swift", "func greet() -> String { return \"ciao\" }", "keyword", "func"),
    ("Lisp common-lisp", "(defun greet (x) (list x \"ciao\"))", "name", "defun"),
    ("Lean lean4", "theorem ident (h : True) : True := by\n  exact h", "keyword", "theorem"),
    ("Lua", "local function add(x) return x + 1 end", "keyword", "local"),
    ("Dart", "void main() { final n = 42; }", "keyword", "void"),
    ("Assembly asm x86asm nasm", "mov eax, 42\nret", "keyword", "mov"),
    ("armasm arm", "mov r0, r1", "keyword", "mov"),
    ("mipsasm mips", "addi $t0, $t0, 1", "keyword", "addi"),
    ("avrasm", "ldi r16, 42", "keyword", "ldi"),
    ("Delphi dpr", "procedure Hello;\nbegin\nend;", "keyword", "procedure"),
    ("Fortran f90", "program hello\n  print *, 'ciao'\nend program hello", "keyword", "program"),
    ("Erlang erl", "start() -> case 1 of X -> X end.", "keyword", "case"),
    ("Julia jl", "function square(x)\n    return x^2\nend", "keyword", "function"),
    ("Ada adb", "procedure Hello is\nbegin\n   null;\nend Hello;", "keyword", "procedure"),
    ("F# fsharp fs", "let square x = x * x", "keyword", "let"),
    ("COBOL cob cbl", "IDENTIFICATION DIVISION.\nPROGRAM-ID. HELLO.\nPROCEDURE DIVISION.\n    DISPLAY \"ciao\".", "keyword", "IDENTIFICATION"),
    ("Prolog", "parent(alice, bob).\nancestor(X, Y) :- parent(X, Y).", "symbol", "X"),
    ("Pascal pas", "program Hello;\nbegin\n  writeln('ciao');\nend.", "keyword", "program"),
    ("Bash sh", "if true; then echo \"$USER\"; fi", "keyword", "then"),
    ("PowerShell pwsh ps1", "param([string]$Name)\nWrite-Output $Name", "keyword", "param"),
    ("LaTeX tex", r"\documentclass{article}", "keyword", r"\documentclass"),
    ("Markdown md", "# Heading\n\n- `source`", "section", "# Heading"),
    ("Markdown", "- First", "bullet", "-"),
    ("md", "Use `source`", "code", "`source`"),
    ("Mermaid mmd", 'flowchart LR\nA["Start"] --> B', "keyword", "flowchart"),
    ("mermaid", "sequenceDiagram\nAlice->>Bob: Hello", "symbol", "->>"),
    ("mermaid", "erDiagram\nCUSTOMER ||--o{ ORDER : places", "symbol", "||--o{"),
    ("Verilog v vh", "module demo(input wire a);\nendmodule", "keyword", "module"),
    ("SystemVerilog sv svh", "always_ff @(posedge clk) q <= d;", "keyword", "always_ff"),
    ("AMPL", "param price >= 0;\nminimize cost: sum {i in I} price[i];", "keyword", "minimize"),
    ("ampl", "s.t. limit: x <= 1.5e3;", "keyword", "s.t."),
    ("ampl", "set I := 1..4;", "symbol", ".."),
    ("ampl", "param msg symbolic := 'it''s #1';", "string", "'it''s #1'"),
    ("Lean lean4", "example (P : Prop) : P → P := by\n  intro h\n  exact h", "built_in", "exact"),
)


class ChatSyntaxHighlightingTests(unittest.TestCase):
    def test_chat_styles_color_the_emitted_tokens_in_both_themes(self):
        css = (Path(__file__).resolve().parents[1] / "src/renderer/styles.css").read_text(encoding="utf-8")
        for scope in sorted({case[2] for case in CASES}):
            with self.subTest(scope=scope):
                self.assertRegex(css, rf"\.markdown-code-block[^{{}}]*?\.hljs-{scope}(?=[,\s{{])[^{{}}]*{{\s*color:\s*light-dark\(")

    def test_assistant_fences_highlight_saved_and_streaming_code(self):
        for labels, source, scope, token in CASES:
            for label in labels.split():
                for closing in ("", "\n```"):
                    with self.subTest(label=label, closed=bool(closing)):
                        rendered = render_output(f"```{label}\n{source}{closing}", groupActivity=True)
                        block = ElementTree.fromstring(rendered).find(".//pre/code")
                        self.assertIsNotNone(block)
                        self.assertEqual("".join(block.itertext()), source)
                        spans = block.findall(f".//span[@class='hljs-{scope}']")
                        self.assertIn(token, [span.text.strip() for span in spans if span.text])

    def test_lean_nested_comments_and_cobol_source_formats(self):
        cases = (
            ("lean4", "/- outer /- inner -/ end -/\ndef text := \"<x>\"",
             [("comment", "/- outer /- inner -/ end -/"), ("keyword", "def"), ("string", '"<x>"')]),
            ("cobol", '000100* fixed comment\n000200 DISPLAY "say ""hi""".',
             [("comment", "000100* fixed comment"), ("keyword", "DISPLAY"), ("string", '"say ""hi"""')]),
            ("cobol", "program-id. demo. *> free comment",
             [("keyword", "program-id"), ("comment", "*> free comment")]),
        )
        for label, source, expected in cases:
            with self.subTest(label=label, source=source):
                rendered = render_output(f"```{label}\n{source}\n```", groupActivity=True)
                code = ElementTree.fromstring(rendered).find(".//pre/code")
                self.assertEqual("".join(code.itertext()), source)
                for scope, token in expected:
                    spans = code.findall(f".//span[@class='hljs-{scope}']")
                    self.assertIn(token, ["".join(span.itertext()) for span in spans])

    def test_latex_source_alongside_supported_formulas(self):
        formula = r"\frac{a}{b}"
        for label in ("tex", "LaTeX"):
            html = render_output(f"```{label}\n{formula}\n```", groupActivity=True)
            self.assertIn('class="katex"', html)
            code = ElementTree.fromstring(html).find(".//pre/code")
            self.assertEqual("".join(code.itertext()), formula)
            self.assertEqual(code.find("span[@class='hljs-keyword']").text, r"\frac")
        document = "\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}"
        html = render_output(f"```tex\n{document}\n```", groupActivity=True)
        self.assertNotIn("markdown-math", html)
        self.assertEqual("".join(ElementTree.fromstring(html).find(".//pre/code").itertext()), document)
        math = render_output(f"```math\n{formula}\n```", groupActivity=True)
        self.assertIn('class="katex"', math)
        self.assertNotIn("<pre>", math)

    def test_mermaid_diagram_uses_the_original_completed_source(self):
        source = 'flowchart LR\nA["<start>"] -->|go| B'
        for label in ("Mermaid", "mmd"):
            for closing in ("", "\n```"):
                with self.subTest(label=label, closed=bool(closing)):
                    html = render_output(f"```{label}\n{source}{closing}", groupActivity=True)
                    root = ElementTree.fromstring(html)
                    figure = root.find(".//figure[@class='markdown-mermaid-preview']")
                    if closing:
                        self.assertIsNotNone(figure)
                        # XML normalizes newlines in attributes, unlike the browser's HTML parser.
                        self.assertIn(f'data-mermaid-source="{escape(source)}"', html)
                    else:
                        self.assertIsNone(figure)
                    code = root.find(".//pre/code")
                    self.assertEqual("".join(code.itertext()), source)
                    self.assertEqual(code.find("span[@class='hljs-symbol']").text, "-->")

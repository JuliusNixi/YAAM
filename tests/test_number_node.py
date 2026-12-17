import json
import unittest

from engine.errors import EngineError
from engine.nodes.number import parse_number


class NumberParsingTests(unittest.TestCase):
    def test_decimal_comma_and_point_produce_the_same_json_number(self):
        cases = [
            ("3,14", "3.14"),
            ("  +3,14\t", "3.14"),
            ("-3,14", "-3.14"),
            (",5", "0.5"),
            ("-,5", "-0.5"),
            ("3,", "3.0"),
            ("1,25e+2", "125.0"),
            ("-2,5E-2", "-0.025"),
            ("0,0", "0.0"),
        ]
        for source, expected in cases:
            with self.subTest(source=source):
                actual = parse_number(source)
                self.assertEqual(actual, expected)
                self.assertEqual(parse_number(source.replace(",", ".")), actual)
                self.assertIsInstance(json.loads(actual), float)

    def test_existing_integer_and_exponent_forms_remain_canonical(self):
        for source, expected in [("0", "0"), (" +003 ", "3"), ("-42", "-42"),
                                 ("1e2", "100.0"), (".5", "0.5"), ("3.", "3.0")]:
            with self.subTest(source=source):
                self.assertEqual(parse_number(source), expected)

    def test_ambiguous_nonfinite_and_nonstring_values_are_rejected(self):
        invalid = [
            "1.234,56", "1,234.56", "1,2,3", ",,5", "3,,", "1..5", ",", ".",
            "1 234,56", "1, 5", "1,e", "NaN", "nan", "Infinity", "-Infinity",
            "1e309", "-1,2e309", "", " \t ", None, False, 0, 3.14, [], {}, b"3,14",
        ]
        for source in invalid:
            with self.subTest(source=source):
                with self.assertRaisesRegex(EngineError, "Could not parse .* as a number"):
                    parse_number(source)


if __name__ == "__main__":
    unittest.main()

"""Prospective insertion must use the same causal reference rules as settings."""
import copy
import json
import unittest

from engine.reference_context import insertion_options, prepare_reference_context
from engine.refs import compute_config, print_config
from engine.walk import START, STOP
from tests.test_reference_availability import control, edge, graph, text


def number(name, index, value="2"):
    return {"type": "number", "name": name, "x": 20, "y": 30,
            "numberIndex": index, "value": value}


def context(connection, kind="print", name="Inserted"):
    return {"name": name, "type": kind, "edge": copy.deepcopy(connection)}


def chain():
    return graph(
        [number("Number", 1, "3,14"), text("Text", 1, "Original \"text\" 🐬"),
         {"type": "boolean", "name": "Boolean", "x": 0, "y": 100,
          "booleanIndex": 1, "value": "TRUE"},
         {"type": "color", "name": "Color", "x": 0, "y": 200,
          "colorIndex": 1, "value": "rgb(1,  2,3)"}],
        [edge(START, "Number"), edge("Number", "Text"),
         edge("Text", "Boolean"), edge("Boolean", "Color"), edge("Color", STOP)],
    )


def values(result, field="options"):
    return [item["value"] for item in result[field]]


class ReferenceContextTests(unittest.TestCase):
    def assert_rejected(self, workflow, selected, kind="print"):
        result = prepare_reference_context(workflow, selected, kind)
        self.assertFalse(result["ok"])
        self.assertTrue(result["errors"])
        self.assertNotIn("workflow", result)
        return result

    def test_splits_only_the_selected_connection_and_preserves_original_data(self):
        workflow = chain()
        workflow["metadata"] = {"preserve": ["all", "values"]}
        original = copy.deepcopy(workflow)
        selected = context(workflow["edges"][2])
        selected.update(source="untrusted", x=999, other={"unused": True})
        selected_before = copy.deepcopy(selected)
        result = prepare_reference_context(workflow, selected, "print")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["nodeName"], "Inserted")
        self.assertEqual(result["context"], context(workflow["edges"][2]))
        virtual = result["workflow"]
        self.assertEqual(virtual["agents"][:-1], workflow["agents"])
        self.assertEqual(virtual["agents"][-1], {"name": "Inserted", "type": "print"})
        self.assertEqual(virtual["edges"], [*workflow["edges"][:2], edge("Text", "Inserted"),
                                            edge("Inserted", "Boolean"), *workflow["edges"][3:]])
        self.assertEqual(virtual["metadata"], workflow["metadata"])
        self.assertEqual(workflow, original)
        self.assertEqual(selected, selected_before)
        virtual["agents"][0]["value"] = "changed only in the prepared copy"
        virtual["metadata"]["preserve"].append("copy only")
        result["context"]["edge"]["from"]["name"] = "copy only"
        self.assertEqual(workflow, original)
        self.assertEqual(selected, selected_before)

    def test_prospective_print_sees_only_prior_outputs_and_prior_boolean_flags(self):
        workflow = chain()
        selected = context(workflow["edges"][2])
        result = print_config(workflow, context=selected)
        self.assertTrue(result["ok"], result)
        self.assertEqual(values(result), ["{{number_1_out}}", "{{text_1_out}}"])
        self.assertEqual(values(result, "asyncOptions"), ["false", "true"])
        rejected = print_config(workflow, "{{text_1_out}}", "{{boolean_1_out}}", context=selected)
        self.assertFalse(rejected["ok"])
        later = print_config(workflow, "{{color_1_out}}", "{{boolean_1_out}}",
                             context=context(workflow["edges"][-1]))
        self.assertTrue(later["ok"], later)
        self.assertEqual(values(later), ["{{number_1_out}}", "{{text_1_out}}",
                                        "{{boolean_1_out}}", "{{color_1_out}}"])
        self.assertEqual(values(later, "asyncOptions"), ["false", "true", "{{boolean_1_out}}"])

    def test_prospective_compute_sees_only_prior_numeric_outputs_including_computes(self):
        workflow = graph(
            [number("First", 1),
             {"type": "compute", "name": "Calculation", "x": 0, "y": 100, "computeIndex": 1,
              "left": "{{number_1_out}}", "operator": "+", "right": "{{number_1_out}}"},
             number("Future", 2)],
            [edge(START, "First"), edge("First", "Calculation"), edge("Calculation", "Future"), edge("Future", STOP)],
        )
        selected = context(workflow["edges"][2], "compute")
        result = compute_config(workflow, context=selected)
        self.assertTrue(result["ok"], result)
        self.assertEqual(values(result), ["{{number_1_out}}", "{{compute_1_out}}"])
        legal = {"left": "{{number_1_out}}", "operator": "%", "right": "{{compute_1_out}}"}
        self.assertTrue(compute_config(workflow, legal, context=selected)["ok"])
        self.assertFalse(compute_config(workflow, {**legal, "right": "{{number_2_out}}"}, context=selected)["ok"])
        after_text = compute_config(chain(), context=context(chain()["edges"][2], "compute"))
        self.assertTrue(after_text["ok"], after_text)
        self.assertEqual(values(after_text), ["{{number_1_out}}"])

    def test_insertion_options_are_stable_exact_edges_with_type_filtered_availability(self):
        workflow = chain()
        for kind in ("print", "compute"):
            with self.subTest(kind=kind):
                result = insertion_options(workflow, kind, "Inserted")
                self.assertTrue(result["ok"], result)
                self.assertEqual([json.loads(item["value"]) for item in result["options"]], workflow["edges"][1:])
                self.assertEqual(result, insertion_options(copy.deepcopy(workflow), kind, "Inserted"))
                for option, connection in zip(result["options"], workflow["edges"][1:]):
                    self.assertEqual(option["value"], json.dumps(connection, separators=(",", ":")))
                    self.assertEqual(option["label"], f"{connection['from']['name']} [{connection['from']['pin']}] → {connection['to']['name']} [{connection['to']['pin']}]")
                    prepared = prepare_reference_context(workflow, context(json.loads(option["value"]), kind), kind)
                    self.assertTrue(prepared["ok"], prepared)
        text_only = graph([text("Text", 1)], [edge(START, "Text"), edge("Text", STOP)])
        self.assertTrue(insertion_options(text_only, "print", "Inserted")["ok"])
        compute_only = insertion_options(text_only, "compute", "Inserted")
        self.assertFalse(compute_only["ok"])
        self.assertEqual(compute_only["errors"][0]["key"], "Add a Number module before creating Compute.")
        self.assertEqual(compute_only["options"], [])

    def test_start_connection_has_no_outputs_and_cannot_offer_print_or_compute(self):
        workflow = chain()
        for kind in ("print", "compute"):
            selected = context(workflow["edges"][0], kind)
            prepared = prepare_reference_context(workflow, selected, kind)
            self.assertTrue(prepared["ok"], prepared,)
            configured = (print_config(workflow, context=selected) if kind == "print"
                          else compute_config(workflow, context=selected))
            self.assertFalse(configured["ok"])
            self.assertEqual(configured["options"], [])

    def test_context_name_type_and_exact_existing_connection_are_required(self):
        workflow = chain()
        base = context(workflow["edges"][1])
        invalid = [None, [], {},
                   *[{**base, "name": name} for name in (None, "", "Bad name", "Café", "x" * 51, "NUMBER", "__start__")],
                   *[{**base, "type": kind} for kind in (None, "", "text", "compute")],
                   *[{**base, "edge": connection} for connection in (
                       None, [], {}, edge("Number", STOP), edge("number", "Text"),
                       {**base["edge"], "extra": True},
                       {"from": {**base["edge"]["from"], "extra": True}, "to": base["edge"]["to"]},
                       {"from": {"name": "Number", "pin": None}, "to": base["edge"]["to"]})]]
        for selected in invalid:
            with self.subTest(selected=selected):
                self.assert_rejected(workflow, selected)
        for kind in (None, "", "text", "Color"):
            self.assert_rejected(workflow, base, kind)

    def test_original_pin_occupancy_and_cycles_cannot_be_repaired_by_virtual_insertion(self):
        baseline = chain()
        malformed = []
        duplicate = copy.deepcopy(baseline)
        duplicate["edges"].append(copy.deepcopy(duplicate["edges"][1]))
        malformed.append((duplicate, duplicate["edges"][1]))
        occupied = copy.deepcopy(baseline)
        occupied["edges"].append(edge("Number", STOP))
        malformed.append((occupied, occupied["edges"][1]))
        bad_pin = copy.deepcopy(baseline)
        bad_pin["edges"][1]["from"]["pin"] = "out1"
        malformed.append((bad_pin, bad_pin["edges"][1]))
        after_stop = copy.deepcopy(baseline)
        after_stop["agents"].append(text("Detached", 2))
        after_stop["edges"].append(edge(STOP, "Detached"))
        malformed.append((after_stop, after_stop["edges"][-1]))
        cycle = graph([control("Fork", "parallel"), control("Join", "merge"), number("Cycle", 1)],
                      [edge(START, "Fork"), edge("Fork", "Join", "out1", "in1"),
                       edge("Fork", STOP, "out2"), edge("Join", "Cycle"), edge("Cycle", "Join", input_="in2")])
        malformed.append((cycle, cycle["edges"][3]))
        for workflow, connection in malformed:
            with self.subTest(workflow=workflow):
                self.assert_rejected(workflow, context(connection))
                self.assertFalse(insertion_options(workflow, "print", "Inserted")["ok"])

    def test_disconnected_no_start_and_blocked_merge_locations_are_unavailable(self):
        detached = chain()
        detached["agents"].extend([number("DetachedNumber", 2), text("DetachedText", 2)])
        detached["edges"].append(edge("DetachedNumber", "DetachedText"))
        self.assert_rejected(detached, context(detached["edges"][-1]))
        offered = insertion_options(detached, "print", "Inserted")
        self.assertTrue(offered["ok"])
        self.assertNotIn(detached["edges"][-1], [json.loads(item["value"]) for item in offered["options"]])
        no_start = chain()
        no_start["startPoint"] = None
        del no_start["edges"][0]
        self.assert_rejected(no_start, context(no_start["edges"][0]))
        self.assertFalse(insertion_options(no_start, "print", "Inserted")["ok"])
        blocked = graph([number("Producer", 1), number("Detached", 2), control("Join", "merge"), text("After", 1)],
                        [edge(START, "Producer"), edge("Producer", "Join", input_="in1"),
                         edge("Detached", "Join", input_="in2"), edge("Join", "After"), edge("After", STOP)])
        self.assert_rejected(blocked, context(blocked["edges"][3]))
        offered = insertion_options(blocked, "print", "Inserted")
        self.assertEqual([json.loads(item["value"]) for item in offered["options"]], [blocked["edges"][1]])

    def test_insertion_before_join_excludes_sibling_outputs_and_after_join_includes_both(self):
        workflow = graph([control("Fork", "parallel"), number("Left", 1), number("Right", 2), control("Join", "merge"), text("After", 1)],
                         [edge(START, "Fork"), edge("Fork", "Left", "out1"), edge("Fork", "Right", "out2"),
                          edge("Left", "Join", input_="in1"), edge("Right", "Join", input_="in2"), edge("Join", "After"), edge("After", STOP)])
        for kind in ("print", "compute"):
            configure = print_config if kind == "print" else compute_config
            before = configure(workflow, context=context(workflow["edges"][3], kind))
            self.assertTrue(before["ok"], before)
            self.assertEqual(values(before), ["{{number_1_out}}"])
            after = configure(workflow, context=context(workflow["edges"][5], kind))
            self.assertTrue(after["ok"], after)
            self.assertEqual(values(after), ["{{number_1_out}}", "{{number_2_out}}"])
            virtual = prepare_reference_context(workflow, context(workflow["edges"][3], kind), kind)["workflow"]
            self.assertIn(edge("Inserted", "Join", input_="in1"), virtual["edges"])

    def test_ambiguous_reference_identifiers_never_make_an_insertion_choice(self):
        for kind, producer in (("print", text), ("compute", number)):
            workflow = graph([producer("First", 1), producer("Second", 1)],
                             [edge(START, "First"), edge("First", "Second"), edge("Second", STOP)])
            result = insertion_options(workflow, kind, "Inserted")
            self.assertFalse(result["ok"], result)
            self.assertEqual(result["options"], [])
        self.assertFalse(insertion_options(chain(), "print", "NuMbEr")["ok"])


if __name__ == "__main__":
    unittest.main()

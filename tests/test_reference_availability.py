"""Independent execution-order invariants for every output-reference selector."""
import copy
import unittest

from engine.availability import available_before, execution_order, graph_predecessors
from engine.walk import START, STOP


def text(name, index, value="literal"):
    return {"type": "text", "name": name, "x": 0, "y": 0,
            "textIndex": index, "text": value}


def control(name, kind, ways=2):
    return {"type": kind, "name": name, "x": 0, "y": 0, "ways": ways}


def edge(left, right, output="bottom", input_="top"):
    return {"from": {"name": left, "pin": output},
            "to": {"name": right, "pin": input_}}


def graph(nodes, edges):
    return {"agents": nodes, "edges": edges,
            "startPoint": {"x": 0, "y": 0}, "stopPoint": {"x": 0, "y": 0}}


def fork_join():
    return graph(
        [text("Before", 1), control("Fork", "parallel"), text("Left", 2),
         text("LeftNext", 3), text("Right", 4), control("Join", "merge"),
         text("After", 5)],
        [edge(START, "Before"), edge("Before", "Fork"),
         edge("Fork", "Left", "out1"), edge("Left", "LeftNext"),
         edge("Fork", "Right", "out2"), edge("LeftNext", "Join", input_="in1"),
         edge("Right", "Join", input_="in2"), edge("Join", "After"),
         edge("After", STOP)],
    )


class ReferenceAvailabilityTests(unittest.TestCase):
    def assert_before(self, workflow, consumer, expected):
        result = available_before(workflow, consumer)
        self.assertEqual(result["errors"], [])
        self.assertEqual(result["available"], set(expected))
        self.assertNotIn(result["consumer"], result["available"])
        self.assertNotIn(START, result["available"])
        self.assertNotIn(STOP, result["available"])
        return result

    def test_linear_chain_only_contains_completed_ancestors(self):
        workflow = graph(
            [text("First", 1), text("Second", 2), text("Third", 3)],
            [edge(START, "First"), edge("First", "Second"),
             edge("Second", "Third"), edge("Third", STOP)],
        )
        original = copy.deepcopy(workflow)
        self.assert_before(workflow, "First", [])
        self.assert_before(workflow, "Second", ["First"])
        self.assert_before(workflow, "Third", ["First", "Second"])
        selected = self.assert_before(workflow, "tHiRd", ["First", "Second"])
        self.assertEqual(selected["consumer"], "Third")
        self.assertEqual(workflow, original)

    def test_parallel_siblings_are_unavailable_until_the_explicit_and_join(self):
        workflow = fork_join()
        self.assert_before(workflow, "Left", ["Before", "Fork"])
        self.assert_before(workflow, "Right", ["Before", "Fork"])
        self.assert_before(workflow, "LeftNext", ["Before", "Fork", "Left"])
        self.assert_before(workflow, "After",
                           ["Before", "Fork", "Left", "LeftNext", "Right", "Join"])

    def test_and_join_availability_is_union_not_intersection_of_branches(self):
        workflow = fork_join()
        result = self.assert_before(workflow, "After",
                                    ["Before", "Fork", "Left", "LeftNext", "Right", "Join"])
        self.assertTrue({"Left", "Right"}.issubset(result["available"]))
        self.assertNotIn("Right", result["before"]["LeftNext"])
        self.assertNotIn("Left", result["before"]["Right"])

    def test_nested_forks_and_joins_keep_inner_and_outer_availability_separate(self):
        workflow = graph(
            [control("Outer", "parallel"), text("Left", 1),
             control("Inner", "parallel"), text("B", 2), text("C", 3),
             control("InnerJoin", "merge"), text("InnerAfter", 4),
             control("OuterJoin", "merge"), text("Final", 5)],
            [edge(START, "Outer"), edge("Outer", "Left", "out1"),
             edge("Outer", "Inner", "out2"), edge("Inner", "B", "out1"),
             edge("Inner", "C", "out2"), edge("B", "InnerJoin", input_="in1"),
             edge("C", "InnerJoin", input_="in2"), edge("InnerJoin", "InnerAfter"),
             edge("Left", "OuterJoin", input_="in1"),
             edge("InnerAfter", "OuterJoin", input_="in2"),
             edge("OuterJoin", "Final"), edge("Final", STOP)],
        )
        self.assert_before(workflow, "B", ["Outer", "Inner"])
        self.assert_before(workflow, "InnerAfter", ["Outer", "Inner", "B", "C", "InnerJoin"])
        self.assert_before(workflow, "Final",
                           ["Outer", "Left", "Inner", "B", "C", "InnerJoin", "InnerAfter", "OuterJoin"])

    def test_a_merge_requires_tokens_from_every_connected_input(self):
        workflow = graph(
            [text("Reachable", 1), text("Detached", 2),
             control("Join", "merge"), text("Consumer", 3)],
            [edge(START, "Reachable"), edge("Reachable", "Join", input_="in1"),
             edge("Detached", "Join", input_="in2"), edge("Join", "Consumer"),
             edge("Consumer", STOP)],
        )
        result = available_before(workflow, "Consumer")
        self.assertTrue(result["errors"])
        self.assertEqual(result["available"], set())
        self.assertIn("Reachable", result["active"])
        self.assertTrue({"Detached", "Join", "Consumer"}.isdisjoint(result["active"]))

    def test_unused_merge_pins_are_capacity_not_extra_required_tokens(self):
        workflow = fork_join()
        next(node for node in workflow["agents"] if node["name"] == "Join")["ways"] = 5
        self.assert_before(workflow, "After",
                           ["Before", "Fork", "Left", "LeftNext", "Right", "Join"])

    def test_detached_consumer_cannot_offer_a_reachable_producer(self):
        workflow = graph([text("Producer", 1), text("Consumer", 2, "{{text_1_out}}")],
                         [edge(START, "Producer"), edge("Producer", STOP)])
        result = available_before(workflow, "Consumer")
        self.assertTrue(result["errors"])
        self.assertEqual(result["available"], set())
        self.assertNotIn("Consumer", result["active"])

    def test_no_start_or_no_start_edge_gives_no_available_outputs(self):
        baseline = graph([text("First", 1), text("Second", 2)],
                         [edge(START, "First"), edge("First", "Second"), edge("Second", STOP)])
        for remove_start in (False, True):
            with self.subTest(remove_start=remove_start):
                workflow = copy.deepcopy(baseline)
                workflow["edges"] = workflow["edges"][1:]
                if remove_start:
                    workflow["startPoint"] = None
                result = available_before(workflow, "Second")
                self.assertTrue(result["errors"])
                self.assertEqual(result["available"], set())

    def test_parallel_with_only_one_connection_does_not_activate_its_child(self):
        workflow = graph([control("Fork", "parallel"), text("Consumer", 1)],
                         [edge(START, "Fork"), edge("Fork", "Consumer", "out1"), edge("Consumer", STOP)])
        result = available_before(workflow, "Consumer")
        self.assertTrue(result["errors"])
        self.assertEqual(result["available"], set())

    def test_one_branch_reaching_stop_does_not_make_it_an_ancestor_of_the_other(self):
        workflow = graph(
            [text("Before", 1), control("Fork", "parallel"), text("EarlyStop", 2),
             text("Producer", 3), text("Consumer", 4)],
            [edge(START, "Before"), edge("Before", "Fork"),
             edge("Fork", "EarlyStop", "out1"), edge("EarlyStop", STOP),
             edge("Fork", "Producer", "out2"), edge("Producer", "Consumer"),
             edge("Consumer", STOP)],
        )
        # Global Stop may prevent Consumer from starting. If Consumer starts,
        # only its causal ancestors are guaranteed to have completed first.
        self.assert_before(workflow, "Consumer", ["Before", "Fork", "Producer"])

    def test_cycle_with_a_reachable_stop_is_rejected_before_any_availability_is_offered(self):
        workflow = graph(
            [control("Fork", "parallel"), control("Join", "merge"),
             text("Consumer", 1, "{{text_2_out}}"), text("Future", 2)],
            [edge(START, "Fork"), edge("Fork", "Join", "out1", "in1"),
             edge("Fork", STOP, "out2"), edge("Join", "Consumer"),
             edge("Consumer", "Future"), edge("Future", "Join", input_="in2")],
        )
        for references in (True, False):
            with self.subTest(references=references):
                workflow["agents"][2]["text"] = "{{text_2_out}}" if references else "literal"
                result = available_before(workflow, "Consumer")
                self.assertTrue(result["errors"])
                self.assertEqual(result["available"], set())
                self.assertTrue(execution_order(workflow)["errors"])

    def test_invalid_topology_and_ambiguous_node_names_never_produce_options(self):
        baseline = graph([text("First", 1), text("Second", 2)],
                         [edge(START, "First"), edge("First", "Second"), edge("Second", STOP)])
        malformed = []
        duplicate_name = copy.deepcopy(baseline)
        duplicate_name["agents"].append(text("first", 3))
        malformed.append(duplicate_name)
        multiple_out = copy.deepcopy(baseline)
        multiple_out["edges"].append(edge("First", STOP))
        malformed.append(multiple_out)
        invalid_pin = copy.deepcopy(baseline)
        invalid_pin["edges"][1]["from"]["pin"] = "out1"
        malformed.append(invalid_pin)
        after_stop = copy.deepcopy(baseline)
        after_stop["edges"].append(edge(STOP, "Second"))
        malformed.append(after_stop)
        unknown_node = copy.deepcopy(baseline)
        unknown_node["edges"][1]["to"]["name"] = "Missing"
        malformed.append(unknown_node)
        for workflow in malformed:
            with self.subTest(workflow=workflow):
                result = available_before(workflow, "Second")
                self.assertTrue(result["errors"])
                self.assertEqual(result["available"], set())

    def test_missing_or_invalid_consumer_is_not_a_global_catalog_request(self):
        workflow = fork_join()
        for consumer in (None, "", "Missing", START, STOP, 1, [], {}):
            with self.subTest(consumer=consumer):
                result = available_before(workflow, consumer)
                self.assertTrue(result["errors"])
                self.assertEqual(result["available"], set())

    def test_graph_predecessors_include_wired_ancestors_without_start(self):
        workflow = graph(
            [text("First", 1), text("Second", 2), text("Third", 3), text("Other", 4)],
            [edge("First", "Second"), edge("Second", "Third"), edge("Third", STOP),
             edge(START, "Other")],
        )
        original = copy.deepcopy(workflow)
        result = graph_predecessors(workflow, "Third")
        self.assertEqual(result["errors"], [])
        self.assertEqual(result["consumer"], "Third")
        self.assertEqual(result["predecessors"], {"First", "Second"})
        self.assertNotIn("Third", result["predecessors"])
        self.assertNotIn("Other", result["predecessors"])
        self.assertNotIn(START, result["predecessors"])
        self.assertNotIn(STOP, result["predecessors"])
        self.assertEqual(workflow, original)
        detached = graph_predecessors(workflow, "First")
        self.assertEqual(detached["errors"], [])
        self.assertEqual(detached["predecessors"], set())

    def test_graph_predecessors_exclude_parallel_siblings_until_the_join(self):
        workflow = fork_join()
        self.assertEqual(graph_predecessors(workflow, "Left")["predecessors"],
                         {"Before", "Fork"})
        self.assertEqual(graph_predecessors(workflow, "After")["predecessors"],
                         {"Before", "Fork", "Left", "LeftNext", "Right", "Join"})
        cyclic = copy.deepcopy(workflow)
        cyclic["edges"].append(edge("After", "Before"))
        self.assertTrue(graph_predecessors(cyclic, "After")["errors"])
        self.assertEqual(graph_predecessors(cyclic, "After")["predecessors"], set())


if __name__ == "__main__":
    unittest.main()

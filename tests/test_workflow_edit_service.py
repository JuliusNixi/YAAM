import unittest

from engine.service import dispatch


def edge(source, target):
    return {"from": {"name": source, "pin": "bottom"}, "to": {"name": target, "pin": "top"}}


class WorkflowEditServiceTests(unittest.TestCase):
    def test_copy_to_another_graph_preserves_types_and_remaps_producers(self):
        nodes = [dict(name="Print", type="print", source="{{compute_9_out}}"),
                 dict(name="Compute", type="compute", computeIndex=9, left="{{number_7_out}}", operator="+", right="3"),
                 dict(name="Amount", type="number", numberIndex=7, value="42"),
                 dict(name="Compare", type="evaluate", evaluateIndex=5, valueType="color")]
        graph = dict(agents=[dict(n, x=20 * i, y=50) for i, n in enumerate(nodes)],
                     edges=[edge("Amount", "Compute"), edge("Compute", "Print")])
        clip = dispatch("workflow.copy", dict(workflow=graph, names=[n["name"] for n in nodes]))
        destination = dict(agents=[dict(name="amount2", type="number", numberIndex=1)], edges=[])
        delta = dispatch("workflow.paste", dict(workflow=destination, clipboard=clip, x=80, y=90))
        by_name = {n["name"]: n for n in delta["agents"]}
        self.assertEqual(delta["errors"], [])
        self.assertEqual(by_name["Amount3"]["numberIndex"], 2)
        self.assertEqual(by_name["Compute2"]["left"], "{{number_2_out}}")
        self.assertEqual(by_name["Print2"]["source"], "{{compute_1_out}}")
        self.assertEqual(by_name["Print2"]["x"], 80)
        self.assertEqual(by_name["Compare2"]["valueType"], "color")
        self.assertEqual(delta["edges"], [edge("Amount3", "Compute2"), edge("Compute2", "Print2")])

    def test_edges_only_paste_does_not_replace_an_occupied_pin(self):
        graph = dict(agents=[dict(name=n) for n in ("A", "B", "C")], edges=[edge("A", "B"), edge("B", "C")])
        clip = dispatch("workflow.copy", dict(workflow=graph, names=[], selectedEdges=[edge("A", "B")]))
        self.assertEqual(clip["edges"], [edge("A", "B")])
        for edges, expected in (([edge("A", "C")], []), ([], [edge("A", "B")])):
            delta = dispatch("workflow.paste", dict(workflow=dict(graph, edges=edges), clipboard=clip))
            self.assertEqual(delta["edges"], expected)
            self.assertEqual(delta["agents"], [])

    def test_cycles_do_not_bind_print_to_an_original_and_occupied_start_survives(self):
        graph = dict(agents=[dict(type="compute", name="Loop", x=10, y=5, left="{{compute_1_out}}", computeIndex=1),
                             dict(type="print", name="Print", x=20, y=5, source="{{compute_1_out}}")],
                     startPoint=dict(x=0, y=0))
        clip = dispatch("workflow.copy", dict(workflow=graph, names=["__start__", "Loop", "Print"]))
        delta = dispatch("workflow.paste", dict(workflow=graph, clipboard=clip))
        self.assertFalse(delta["agents"])
        self.assertIsNone(delta["startPoint"])
        self.assertEqual([title for title, _ in delta["errors"]], ["Compute expression", "Print", "Start"])

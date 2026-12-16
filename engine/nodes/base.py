from engine.outputs import apply_output_refs


class NodeExecutor:
    node_type = ""

    def bind_inputs(self, node, project, outputs):
        apply_output_refs(node, outputs)

    def execute(self, node, project, on_context=None):
        raise NotImplementedError

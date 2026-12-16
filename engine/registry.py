from engine.nodes.evaluate import EvaluateNodeExecutor
from engine.nodes.boolean import BooleanNodeExecutor
from engine.nodes.color import ColorNodeExecutor
from engine.nodes.compute import ComputeNodeExecutor
from engine.nodes.if_node import IfNodeExecutor
from engine.nodes.llm import LlmNodeExecutor
from engine.nodes.number import NumberNodeExecutor
from engine.nodes.print import PrintNodeExecutor
from engine.nodes.open import OpenNodeExecutor
from engine.nodes.shell import ShellNodeExecutor
from engine.nodes.text import TextNodeExecutor
from engine.nodes.write import WriteNodeExecutor

_REGISTRY = {}


def register(executor):
    _REGISTRY[executor.node_type] = executor


def get_executor(node_type):
    return _REGISTRY.get(node_type)


def load_default_executors():
    if _REGISTRY:
        return
    register(LlmNodeExecutor())
    register(ShellNodeExecutor())
    register(TextNodeExecutor())
    register(WriteNodeExecutor())
    register(PrintNodeExecutor())
    register(OpenNodeExecutor())
    register(EvaluateNodeExecutor())
    register(NumberNodeExecutor())
    register(BooleanNodeExecutor())
    register(ColorNodeExecutor())
    register(ComputeNodeExecutor())
    register(IfNodeExecutor())

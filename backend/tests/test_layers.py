import ast
from importlib.util import resolve_name
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SHARED = {"schemas", "enums", "utils"}
RULES = {
    "api": SHARED | {"domain", "service"},
    "service": SHARED | {"domain", "models", "crud", "stores", "skills", "context_engine", "emotion_engine"},
    "emotion_engine": SHARED,
    "crud": SHARED | {"domain", "models", "core"},
    "stores": SHARED | {"core"},
    "skills": SHARED | {"domain"},
    "context_engine": SHARED,
    "domain": SHARED,
    "core": SHARED,
    "models": SHARED,
    "schemas": {"enums", "utils"},
    "enums": set(),
    "utils": set(),
}


def local_imports(path, package, modules):
    for statement in ast.walk(ast.parse(path.read_text())):
        if isinstance(statement, ast.Import):
            yield from (a.name for a in statement.names if a.name in modules)
        if isinstance(statement, ast.ImportFrom):
            relative = "." * statement.level + (statement.module or "")
            base = resolve_name(relative, package)
            for alias in statement.names:
                child = base + "." + alias.name
                if child in modules:
                    yield child
                elif base in modules:
                    yield base


def test_layer_direction_and_import_cycles():
    modules = {}
    for path in (ROOT / "app").rglob("*.py"):
        dotted = ".".join(path.relative_to(ROOT).with_suffix("").parts).removesuffix(".__init__")
        modules[dotted] = path
    graph = {}
    for module, path in modules.items():
        package = module if path.name == "__init__.py" else module.rpartition(".")[0]
        graph[module] = set(local_imports(path, package, modules)) - {module}
        layer = module.split(".")[1:2]
        if layer and layer[0] in RULES:
            for target in graph[module]:
                target_layer = target.split(".")[1]
                assert target_layer == layer[0] or target_layer in RULES[layer[0]], (module, target)

    complete = set()

    def walk(module, active):
        if module in complete:
            return
        assert module not in active, " -> ".join([*active, module])
        for dependency in graph[module]:
            walk(dependency, [*active, module])
        complete.add(module)

    for module in modules:
        walk(module, [])

"""Portable scene contract and expanded-delivery check. Python 3.11+, stdlib only."""
import argparse
import ast
import hashlib
import json
from html.parser import HTMLParser
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[2]
EXPECTED = [("auto", "自动"), ("main", "聊天立姿"), ("sleep", "躺床睡觉")]
RETIRED = {"swing", "eat_rice", "idle-rotation.js"}


class Select(HTMLParser):
    def __init__(self, name):
        super().__init__()
        self.name, self.active, self.items = name, False, []

    def handle_starttag(self, tag, attrs):
        if tag == "select":
            self.active = dict(attrs).get("id") == self.name
        if tag == "option" and self.active:
            self.items.append((dict(attrs).get("value"), ""))

    def handle_data(self, data):
        if self.active and self.items and data.strip():
            self.items[-1] = (self.items[-1][0], data.strip())

    def handle_endtag(self, tag):
        if tag == "select":
            self.active = False


def check_host(folder):
    """Include WPF and packaging sources when present in the receiving workspace."""
    patterns = re.compile(
        r"""(?i)scenes[/\\]+(?:swing|eat_rice)\b|(?:scene:|value=['"]|tag=['"])(?:swing|eat_rice)\b"""
        r"""|idle-rotation\.js|swingSeconds|eatSeconds|setRotation|荡秋千|吃白米饭|自动轮换时间"""
    )
    checked = []
    for path in folder.rglob("*"):
        if path.suffix.lower() not in {".cs",".xaml",".ps1",".wxs",".iss",".csproj",".vcxproj",".props",".targets"}:
            continue
        if set(s.lower() for s in path.relative_to(folder).parts) & {"obj","bin","test","tests","node_modules","vendor"}:
            continue
        if not path.name.endswith(("Tests.cs", "Test.cs")):
            data = path.read_bytes()
            source = data.decode("utf-16" if data.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig")
            assert not patterns.search(source), path.name
            checked.append(path.name)
    return checked


def contract(core):
    avatar = core / "lib/avatar"
    entries = json.loads((avatar / "scene-rules.json").read_bytes())
    assert [(r["id"], r["label"]) for r in entries] == EXPECTED
    models = {r["id"]:r["model"] for r in entries if "model" in r}
    assert models == {"main":"model/fish", "sleep":"scenes/sleep/sleep"}
    # Both request contracts can be checked without booting a server or accessing a database.
    code = core / "backend/app"
    schema = ast.parse((code/"enums/desktop.py").read_bytes())
    scene = next(row.value for row in schema.body if isinstance(row, ast.Assign)
                 and getattr(row.targets[0], "id", None) == "Scene")
    assert ast.literal_eval(scene.slice) == tuple(k for k, _ in EXPECTED)
    for filename, cls in [("desktop.py", "Appearance"), ("pet_expression.py", "WindowAppearance")]:
        nodes = ast.parse((code/"schemas"/filename).read_bytes()).body
        assert any(isinstance(n,ast.ImportFrom) and n.module == "app.enums.desktop"
                   and any(a.name == "Scene" for a in n.names) for n in nodes)
        body = next(row.body for row in nodes if isinstance(row, ast.ClassDef) and row.name == cls)
        assert any(isinstance(n, ast.AnnAssign) and n.target.id == "scene"
                   and getattr(n.annotation, "id", None) == "Scene" for n in body)
    files = set()
    for stem in models.values():
        path = avatar / (stem + ".model3.json")
        files.add(path)
        refs = json.loads(path.read_bytes())["FileReferences"]
        names = [refs["Moc"], *refs["Textures"], refs["DisplayInfo"]]
        names.extend(e["File"] for e in refs.get("Expressions", []))
        names.extend(m["File"] for group in refs["Motions"].values() for m in group)
        if "Physics" in refs:
            names.append(refs["Physics"])
        for name in names:
            asset = (path.parent / name).resolve()
            assert asset.is_relative_to(avatar) and asset.stat().st_size, name
            files.add(asset)
    assert avatar / "scenes/expressions/closed.exp3.json" in files
    assert set(avatar.rglob("*.model3.json")) == {avatar / (stem+".model3.json") for stem in models.values()}
    assert not any(part.name.lower() in RETIRED for part in avatar.rglob("*"))
    for name, selector in (("mac-center", "macScene"), ("settings", "petScene"), ("emotions", "petScene")):
        html = (core / "backend/app/api" / (name + ".html")).read_text(encoding="utf-8")
        ui = Select(selector)
        ui.feed(html)
        assert ui.items == EXPECTED, (name, ui.items)
        assert not re.search("petSwing|petEat|轮换|荡秋千|吃白米饭", html), name
    for path in [*avatar.glob("*.js"), *avatar.glob("desktop/*")]:
        if path.suffix in {".js", ".css", ".html", ".m"}:
            assert not re.search(r"""['"](?:swing|eat_rice)['"]|轮换|荡秋千|吃白米饭|swingSeconds|eatSeconds|setRotation""",
                                 path.read_text(encoding="utf-8")), path.name
    assert "ParamHairSwing" in (avatar / "actions.js").read_text(encoding="utf-8")
    return files


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--installed", type=Path, help="Expanded application root, never a source checkout")
    cli.add_argument("--windows-host", type=Path, help="Require a Windows source directory and inspect host controls")
    args = cli.parse_args()
    windows = []
    for folder in [ROOT/"apps", ROOT/"packaging", ROOT/"windows"]:
        if folder.is_dir():
            windows.extend(check_host(folder))
    if args.windows_host:
        extra = check_host(args.windows_host.resolve(strict=True))
        assert extra, "No Windows host sources"
        windows.extend(extra)
    if not __debug__:
        raise RuntimeError("请启用断言")
    files = contract(ROOT)
    core = ROOT
    if args.installed:
        installed = args.installed.resolve(strict=True)
        assert installed != ROOT
        manifests = list(installed.rglob("scene-rules.json"))
        assert len(manifests) == 1, manifests
        core = manifests[0].parents[2]
        assert core.is_relative_to(installed)
        assert {p.relative_to(core) for p in contract(core)} == {p.relative_to(ROOT) for p in files}
        for p in installed.rglob("*"):
            assert p.name.lower() not in RETIRED, p.name
            assert not re.search(r"^(swing|eat_rice)\.(moc3|model3\.json|cdi3\.json)$",p.name.lower()), p.name
        for p in (core / "lib/avatar").rglob("*"):
            if p.is_file():
                ref = ROOT / p.relative_to(core)
                assert p.read_bytes() == ref.read_bytes(), p.name
        for p in (core / "lib/avatar/scenes").rglob("*"):
            assert not p.is_file() or p.relative_to(core) in {x.relative_to(ROOT) for x in files}, p.name
    print(json.dumps(dict(installed=bool(args.installed), modes=EXPECTED,
        windows_sources=sorted(set(windows)), resources={p.relative_to(ROOT).as_posix():hashlib.sha256(p.read_bytes()).hexdigest()
                   for p in sorted(files)}), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()

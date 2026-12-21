#!/usr/bin/env python3
"""Compare an installed Codex app-server schema with the reviewed wire surface."""
import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

BASELINE = Path(__file__).resolve().parents[1] / "crates/agenta-runtime/src/codex/known_protocol.json"


def signature(schema):
    # Ignore ordering, examples, defaults and documentation. Preserve unions,
    # array element types, named parameter contracts and discriminator types.
    if isinstance(schema, bool):
        return "any" if schema else "never"
    if "allOf" in schema:
        return "&".join(sorted(signature(item) for item in schema["allOf"]))
    if "$ref" in schema:
        return schema["$ref"].rsplit("/", 1)[-1]
    for union in ("anyOf", "oneOf"):
        if union in schema:
            return "|".join(sorted(signature(item) for item in schema[union]))
    kind = schema.get("type", "any")
    if isinstance(kind, list):
        return "|".join(sorted(signature(dict(schema, type=k)) for k in kind))
    if kind == "array":
        return "[" + signature(schema["items"]) + "]"
    return kind


def variants(schema, discriminator):
    for branch in schema["oneOf"]:
        props = branch["properties"]
        tag = props[discriminator]
        names = tag["enum"] if "enum" in tag else [tag["const"]]
        for name in names:
            yield name, props


def extract(root):
    def read(name):
        return json.loads((root / (name + ".json")).read_text())

    def fields(properties):
        return {key: signature(value) for key, value in properties.items()}

    completed = read("v2/ItemCompletedNotification")
    initialize = read("v1/InitializeParams")
    items = completed["definitions"]["ThreadItem"]
    caps = initialize["definitions"]["InitializeCapabilities"]
    # A stable $ref name doesn't imply a stable contract. Walk definitions
    # reachable from the assistant payload once, including cyclic references.
    dependencies = {}

    def visit(node):
        if isinstance(node, list):
            for child in node:
                visit(child)
        elif isinstance(node, dict):
            ref = node.get("$ref")
            if ref and ref not in dependencies:
                definition = completed["definitions"][ref.rsplit("/", 1)[-1]]
                dependencies[ref] = {
                    "type": signature(definition),
                    "fields": fields(definition.get("properties", {})),
                    "required": {name: True for name in definition.get("required", [])},
                    "enum": {str(value): True for value in definition.get("enum", [])},
                }
                visit(definition)
            for child in node.values():
                visit(child)

    visit(dict(variants(items, "type"))["agentMessage"])
    return {
        "requests": {method: signature(props["params"]) for method, props
                     in variants(read("ServerRequest"), "method")},
        "items": {name: fields(props) for name, props in variants(items, "type")},
        "capabilities": fields(caps["properties"]),
        "initialize": fields(initialize["properties"]),
        "agentMessageRefs": dependencies,
        "notifications": {method: True for method, _ in variants(read("ServerNotification"), "method")},
    }


def compare(expected, actual, path=""):
    level = 0
    for key in sorted(expected.keys() | actual.keys()):
        symbol = f"{path}.{key}" if path else key
        if key not in actual:
            print(f"Breaking - removed {symbol}")
            level = 2
        elif key not in expected:
            print(f"New Unregistered - {symbol}")
            level = max(level, 1)
        elif isinstance(expected[key], dict) and isinstance(actual[key], dict):
            level = max(level, compare(expected[key], actual[key], symbol))
        elif expected[key] != actual[key]:
            print(f"Breaking - {symbol} changed from {expected[key]} to {actual[key]}")
            level = 2
    return level


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--schema-dir", type=Path, help="Use a previously generated schema directory")
    args = parser.parse_args()
    try:
        with tempfile.TemporaryDirectory() as tmp:
            if not args.schema_dir:
                subprocess.run(["codex", "app-server", "generate-json-schema", "--out", tmp],
                               check=True, timeout=30)
            manifest = json.loads(BASELINE.read_text())
            level = compare(manifest["surface"], extract(args.schema_dir or Path(tmp)))
            if level == 0:
                print(f"Clean - matches {manifest['baseline']}")
            return level
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        print(f"Breaking - could not verify Codex schema ({error})", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())

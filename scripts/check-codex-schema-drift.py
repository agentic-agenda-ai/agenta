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


def referenced_contracts(document, root):
    """Track referenced fields and enum alternatives, not just $ref names."""
    contracts = {}

    def contract(node):
        if not isinstance(node, dict):
            return signature(node)
        if "$ref" in node:
            key = signature(node)
            if key not in contracts:
                contracts[key] = {}  # Break recursive references.
                contracts[key] = contract(document["definitions"][key])
            return key
        for union in ("anyOf", "oneOf", "allOf"):
            if union in node:
                # Key alternatives by wire discriminator, not schema order.
                branches = {}
                for part in node[union]:
                    tag = part.get("properties", {}).get("type", part)
                    label = tag.get("enum", [tag.get("const", signature(part))])[0]
                    branches.setdefault(str(label), []).append(contract(part))
                return {union: {k: v[0] if len(v) == 1 else sorted(v, key=str)
                                for k, v in branches.items()}}
        if "enum" in node:
            return {"enum": {str(value): signature(node) for value in node["enum"]}}
        if "const" in node:
            return {"const": node["const"]}
        if "properties" in node:
            required = node.get("required", [])
            return {"type": signature(node), "fields": {
                k: {"required": k in required, "type": contract(v)}
                for k, v in node["properties"].items()}}
        if "items" in node:
            return {"array": signature(node), "element": contract(node["items"])}
        return signature(node)

    for part in root:
        contract(part)
    return contracts


def extract(root):
    def read(name):
        return json.loads((root / (name + ".json")).read_text())

    def fields(properties):
        return {key: signature(value) for key, value in properties.items()}

    completed = read("v2/ItemCompletedNotification")
    initialize = read("v1/InitializeParams")
    items = completed["definitions"]["ThreadItem"]
    caps = initialize["definitions"]["InitializeCapabilities"]
    requests = read("ServerRequest")
    params = {method: props["params"] for method, props in variants(requests, "method")}
    assistant = dict(variants(items, "type"))["agentMessage"]
    return {
        "requests": fields(params),
        "requestRefs": referenced_contracts(requests, params.values()),
        "items": {name: fields(props) for name, props in variants(items, "type")},
        "capabilities": fields(caps["properties"]),
        "initialize": fields(initialize["properties"]),
        "agentMessageRefs": referenced_contracts(completed, assistant.values()),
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
            manifest["surface"].update(json.loads(Path(__file__).with_name("codex-reference-contracts.json").read_text()))
            level = compare(manifest["surface"], extract(args.schema_dir or Path(tmp)))
            if level == 0:
                print(f"Clean - matches {manifest['baseline']}")
            return level
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        print(f"Breaking - could not verify Codex schema ({error})", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())

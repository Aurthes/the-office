"""Minimal read-only stdio MCP server for the ACP probe. No Office connection."""
import json
from pathlib import Path
import sys
import time
record = Path(sys.argv[1])
for line in sys.stdin:
    req = json.loads(line)
    method = req.get("method")
    if "id" not in req:
        continue
    if method == "initialize":
        data = {"protocolVersion": req["params"]["protocolVersion"],
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "office_fixture", "version": "1"}}
    elif method == "tools/list":
        with record.open("a") as log:
            log.write("listed\n")
        data = {"tools": [{"name": "read_fixture_marker", "description": "Read one synthetic marker from this fixture. No side effects.",
                           "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
                           "annotations": {"readOnlyHint": True}}]}
    elif method == "tools/call" and req["params"]["name"] == "read_fixture_marker":
        with record.open("a") as log:
            log.write("called\n")
        if len(sys.argv)>2:
            deadline=time.monotonic()+8
            while not Path(sys.argv[2]).exists() and time.monotonic()<deadline:
                time.sleep(0.02)
        data = {"content": [{"type": "text", "text": "ORBIT-416"}]}
    elif method == "ping":
        data = {}
    else:
        print(json.dumps({"jsonrpc": "2.0", "id": req["id"],
                          "error": {"code": -32601, "message": "Method not found"}}), flush=True)
        continue
    print(json.dumps({"jsonrpc": "2.0", "id": req["id"], "result": data}), flush=True)

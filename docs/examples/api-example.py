#!/usr/bin/env python3
"""nodeyard API example: list models, chat, stream, usage, unload.

Run:  NODEYARD_URL=https://<dashboard-host>/api/v1 NODEYARD_KEY=ny_... python3 api-example.py
NODEYARD_KEY is a named key from the dashboard's API keys page, or the shared server key.
Asking for a model that isn't loaded makes nodeyard switch to it.
"""
import json
import os
import sys
import urllib.error
import urllib.request

BASE = os.environ.get("NODEYARD_URL", "http://127.0.0.1:9092/api/v1").rstrip("/")
KEY = os.environ.get("NODEYARD_KEY") or sys.exit("Set NODEYARD_KEY first.")


def call(method, path, body=None, stream=False):
    req = urllib.request.Request(
        BASE + "/" + path, method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json"})
    resp = urllib.request.urlopen(req, timeout=600)
    return resp if stream else json.load(resp)


models = [m["id"] for m in call("GET", "models")["data"]]
print("Models:", ", ".join(models))
model = os.environ.get("NODEYARD_MODEL") or models[0]

r = call("POST", "chat/completions", {"model": model, "messages": [{"role": "user", "content": "Say hi in five words."}]})
print("Answer:", r["choices"][0]["message"]["content"])
print("Tokens:", r.get("usage"))

resp = call("POST", "chat/completions", {"model": model, "stream": True,
                                          "messages": [{"role": "user", "content": "Count to five."}]}, stream=True)
for line in resp:
    line = line.decode().strip()
    if line.startswith("data: ") and line != "data: [DONE]":
        choices = json.loads(line[6:]).get("choices") or [{}]
        print((choices[0].get("delta") or {}).get("content") or "", end="", flush=True)
print()

try:
    u = call("GET", "usage")["key"]["usage"]
    print("Today:", u["today"])
    print("Total:", u["total"])
except urllib.error.HTTPError as e:
    print("No usage:", e.code)

print(call("POST", "models/unload", {}))

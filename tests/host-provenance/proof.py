"""Disposable-only proof of native session location and freshness; no plugins."""
from base64 import b64encode
from contextlib import contextmanager
from http.client import HTTPConnection
from pathlib import Path
from subprocess import Popen, STDOUT, run
from tempfile import mkdtemp
from urllib.parse import urlencode
import json
import os
import secrets
import sys
import time

binary, version, port, root = sys.argv[1:]
root = Path(root)
A, B = root / "fixtures/A", root / "fixtures/B with space"
evidence = root / "evidence"
base = f"http://127.0.0.1:{port}"
password = secrets.token_urlsafe(32)
credential = b64encode(f"opencode:{password}".encode()).decode()
database = Path(mkdtemp(prefix="proof-", dir=root / "data")) / "fixture.db"
env = {**os.environ, "OPENCODE_PASSWORD": password, "OPENCODE_DB": str(database)}

def command(*args, use_cli_env=False, status=0):
    res = run(args, env=env if use_cli_env else None, capture_output=True, text=True, timeout=15)
    print("$", repr(args), "exit", res.returncode, flush=True)
    assert res.returncode == status, res.stderr
    if res.stderr:
        print(res.stderr, end="")
    if res.stdout:
        print(res.stdout, end="")
    return res.stdout

def location_query(directory):
    assert directory in (A, B)
    return "?" + urlencode({"location[directory]": str(directory)})

def request(label, method, path, *, status=200, payload=None, auth=True, headers=None):
    conn = HTTPConnection("127.0.0.1", int(port), timeout=10)
    h = dict(headers or {})
    if auth:
        h["Authorization"] = "Basic " + credential
    if payload is not None:
        h["Content-Type"] = "application/json"
    print(f"{label}: {method} {base}{path}" + (f" {json.dumps(payload)}" if payload is not None else ""))
    try:
        conn.request(method, path, body=json.dumps(payload) if payload is not None else None, headers=h)
        response = conn.getresponse()
        raw = response.read()
        (evidence / f"proof-{label}.body").write_bytes(raw)
        print(f"  HTTP {response.status} {response.getheader('Content-Type') or ''}")
        assert response.status == status, (label, raw)
        return json.loads(raw) if raw else None
    finally:
        conn.close()

def assert_location(info, expected):
    assert info["directory"] == str(expected), info
    assert info["project"]["directory"] == str(expected), info
    assert info["project"]["canonical"] == str(expected), info
    assert info["project"]["id"] == projects[expected], info

def assert_session(obj, where, agent=None, parent=None):
    result = obj["data"]
    assert result["id"].startswith("ses"), result
    assert result["location"]["directory"] == str(where), result
    assert result["projectID"] == projects[where], result
    assert result.get("parentID") == parent, result
    if agent:
        assert result["agent"] == agent, result
    print("  verified session", result["id"], result["location"]["directory"], result.get("agent"))
    return result

@contextmanager
def serve(label):
    args = [binary, "serve", "--hostname", "127.0.0.1", "--port", port, "--print-logs", "--log-level", "debug"]
    print("$", args, "cwd", A)
    log_path = evidence / f"proof-{label}.server.log"
    with log_path.open("w") as log:
        with Popen(args, stdout=log, stderr=STDOUT, env=env, cwd=A) as proc:
            try:
                for _ in range(100):
                    assert proc.poll() is None, proc.returncode
                    assert os.readlink(f"/proc/{proc.pid}/cwd") == str(A)
                    with log_path.open() as captured:
                        if any(line.strip() == f"server listening on {base}" for line in captured):
                            break
                    time.sleep(0.05)
                else:
                    raise TimeoutError("foreground server never reported ready")
                listening = command("ss", "-tlpn")
                assert f"127.0.0.1:{port}" in listening and f"pid={proc.pid}," in listening
                request(label + "-unauth", "GET", "/api/info", status=401, auth=False)
                info = request(label + "-info", "GET", "/api/info")
                assert (info["version"], info["pid"], info["urls"]) == (version, proc.pid, [base]), info
                assert info["paths"]["tmp"] == str(root / "tmp/opencode"), info
                assert_location(request(label + "-location-default", "GET", "/api/location"), A)
                for target in (A, B):
                    assert_location(request(label + "-location-"+target.name[0], "GET",
                                            "/api/location"+location_query(target)), target)
                assert not (root / "state/opencode/service.json").exists()
                yield proc
            finally:
                proc.terminate()
                proc.wait(timeout=10)
                print(label, "foreground PID", proc.pid, "terminated; exit", proc.returncode)
    raw = log_path.read_text()
    assert password not in raw and credential not in raw

class Events:
    def __init__(self, conn, stream, trace):
        self.conn = conn
        self.stream = stream
        self.trace = trace
        self.all = []

    def next(self):
        while True:
            line = self.stream.readline()
            if not line:
                raise EOFError("SSE stream disconnected")
            self.trace.write(line)
            self.trace.flush()
            if line.startswith(b"data: "):
                event = json.loads(line[6:])
                self.all.append(event)
                print("  SSE", event["type"], event.get("data", {}).get("sessionID"),
                      event.get("durable", {}).get("seq"), event.get("location"))
                return event

    def until(self, verb, session_id):
        for _ in range(100):
            event = self.next()
            if event["type"] == verb and event["data"].get("sessionID") == session_id:
                return event
        raise RuntimeError((verb, session_id, "not found in first 100 events"))

@contextmanager
def events(label, *types):
    conn = HTTPConnection("127.0.0.1", int(port), timeout=15)
    path = "/api/event?" + urlencode([("types", t) for t in types])
    print(f"{label}: GET {base}{path}")
    try:
        conn.request("GET", path, headers={"Authorization": "Basic " + credential, "Accept": "text/event-stream"})
        raw = conn.getresponse()
        print(f"  HTTP {raw.status} {raw.getheader('Content-Type')}")
        assert raw.status == 200 and raw.getheader("Content-Type") == "text/event-stream"
        with (evidence / f"proof-{label}.sse").open("wb") as trace:
            listener = Events(conn, raw, trace)
            assert listener.next()["type"] == "server.connected"
            yield listener
    finally:
        conn.close()

def created(event, session, where):
    assert event["type"] == "session.created", event
    assert event["id"] and isinstance(event["created"], (int, float)), event
    assert event["durable"]["aggregateID"] == session["id"], event
    assert isinstance(event["durable"]["seq"], int), event
    assert event["data"]["sessionID"] == session["id"], event
    assert event["data"]["projectID"] == projects[where], event
    assert event["data"]["location"]["directory"] == str(where), event
    assert event["location"]["directory"] == str(where), event
    assert event["data"].get("parentID") == session.get("parentID"), event

def create(label, title, where, *, agent=None, parent=None, session_id=None):
    assert where in (A, B) and where.resolve(strict=True) == where
    payload = {"title": title, "location": {"directory": str(where)}}
    if agent:
        payload["agent"] = agent
    if parent:
        payload["parentID"] = parent
    if session_id:
        payload["id"] = session_id
    return request(label, "POST", "/api/session", payload=payload)

assert Path.cwd() == A
assert "OPENCODE_PASSWORD" not in os.environ
print("isolated network namespace", os.readlink("/proc/self/ns/net"), "cwd", Path.cwd())
assert [line.split(maxsplit=1)[0] for line in command("ip", "-br", "a").splitlines()] == ["lo"]
assert command(binary, "--version").strip() == "opencode v"+version
paths = command(binary, "debug", "paths", use_cli_env=True)
assert all(Path(line.split(maxsplit=1)[1]).is_relative_to(root) for line in paths.splitlines())
assert str(database) in paths
projects = {}
for d in (A, B):
    if not (d / ".git").is_dir():
        command("git", "-C", str(d), "init", "-q", "-b", "main")
    if run(["git", "-C", str(d), "rev-parse", "--verify", "HEAD"], capture_output=True).returncode:
        command("git", "-C", str(d), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                "commit", "-q", "--allow-empty", "-m", f"Fixture {d.name}")
    top, identity = command("git", "-C", str(d), "rev-parse", "--show-toplevel", "HEAD").splitlines()
    assert top == str(d) and top == str(d.resolve(strict=True))
    assert command("git", "-C", str(d), "remote") == ""
    assert command("git", "-C", str(d), "status", "--porcelain=v1") == ""
    projects[d] = identity
assert len(set(projects.values())) == 2

with serve("first"):
    spec = request("openapi", "GET", "/openapi.json")
    query = spec["paths"]["/api/location"]["get"]["parameters"][0]
    assert (query["name"], query["style"], query["explode"]) == ("location", "deepObject", True), query
    operation = spec["paths"]["/api/session"]["post"]
    assert operation["operationId"] == "session.create" and not operation.get("parameters")
    assert "location" in operation["requestBody"]["content"]["application/json"]["schema"]["properties"]
    assert spec["paths"]["/api/event"]["get"]["operationId"] == "event.subscribe"
    assert request("empty-list", "GET", "/api/session")["data"] == []
    assert_location(json.loads(command(binary, "api", "--server", base, "location.get",
                                       "--param", f"location[directory]={B}", use_cli_env=True)), B)
    assert_location(request("flat-location-control", "GET", "/api/location?"+urlencode({"directory":str(B)})), A)
    with events("first", "session.created") as listener:
        initial = assert_session(create("create-A", "fixture A", A, agent="build"), A, "build")
        created(listener.until("session.created", initial["id"]), initial, A)
        by_cli_body = command(binary, "api", "--server", base, "session.create",
                              "--param", f"location[directory]={A}",
                              "--data", json.dumps({"title":"fixture B", "agent":"plan",
                                                    "location":{"directory":str(B)}}),
                              use_cli_env=True)
        (evidence / "proof-create-B.body").write_text(by_cli_body)
        reviewer = assert_session(json.loads(by_cli_body), B, "plan")
        created(listener.until("session.created", reviewer["id"]), reviewer, B)
        child = assert_session(create("create-child", "fixture child", A, agent="plan", parent=reviewer["id"]),
                               B, "plan", reviewer["id"])
        created(listener.until("session.created", child["id"]), child, B)
        by_query_only = command(binary, "api", "--server", base, "session.create",
                                "--param", f"location[directory]={B}", "-H", f"x-opencode-directory:{B}",
                                "--data", '{"title":"fixture: create query/header only"}', use_cli_env=True)
        fallback = assert_session(json.loads(by_query_only), A)
        created(listener.until("session.created", fallback["id"]), fallback, A)
    for where, expected in ((A, {initial["id"], fallback["id"]}), (B, {reviewer["id"], child["id"]})):
        scoped = request("list-"+where.name[0], "GET", "/api/session?"+urlencode({"directory":str(where)}))
        assert {s["id"] for s in scoped["data"]} == expected
        assert all(s["location"]["directory"] == str(where) for s in scoped["data"])

epoch = int(time.time()*1000)
with serve("restart"):
    with events("restart", "session.created", "session.renamed", "session.execution.started",
                "session.execution.interrupted", "session.deleted") as listener:
        old = assert_session(request("get-survivor", "GET", f"/api/session/{initial['id']}"), A, "build")
        assert old["time"]["created"] == initial["time"]["created"]
        retry = assert_session(create("recreate-surviving-id", "try to claim freshness", B, session_id=old["id"]),
                               A, "build")
        assert retry["title"] == initial["title"]
        request("rename-survivor", "PATCH", f"/api/session/{initial['id']}", status=204,
                payload={"title": "continued fixture session"})
        listener.until("session.renamed", old["id"])
        request("resume-survivor", "POST", f"/api/session/{initial['id']}/prompt",
                payload={"text":"Fixture-only resumed execution; no external model is configured.", "resume":True})
        listener.until("session.execution.started", old["id"])
        interruption = request("interrupt-survivor", "POST", f"/api/session/{initial['id']}/interrupt?resume=false")
        assert interruption["interrupted"] is True, interruption
        listener.until("session.execution.interrupted", old["id"])
        request("wait-survivor", "POST", f"/api/experimental/session/{initial['id']}/wait", status=204, payload={})
        fresh = assert_session(create("post-epoch-create", "new after epoch", B), B)
        born = listener.until("session.created", fresh["id"])
        created(born, fresh, B)
        assert fresh["id"] not in {initial["id"], reviewer["id"], child["id"], fallback["id"]}
        assert born["created"] >= epoch and old["time"]["created"] <= epoch
        assert [e["data"]["sessionID"] for e in listener.all if e["type"] == "session.created"] == [fresh["id"]]
        # An import of an old record can also emit the public Created event today.
        imported_id = "ses_fixture_import_"+secrets.token_hex(8)
        imported = assert_session(request("import-old", "POST", "/api/experimental/session/import",
                                         payload={"info":{**initial,"id":imported_id}, "messages":[],
                                                  "location":{"directory":str(B)}}), B, "build")
        assert imported["id"] == imported_id and imported["time"]["created"] == initial["time"]["created"]
        imported_event = listener.until("session.created", imported_id)
        created(imported_event, imported, B)
        assert imported_event["created"] >= epoch
        # The imported projection timestamp is supplied by the importer, not a provenance signal.
        pretender_id = "ses_fixture_import_"+secrets.token_hex(8)
        claimed_creation = int(time.time()*1000)
        pretender = assert_session(request("import-claimed-new", "POST", "/api/experimental/session/import",
                                           payload={"info":{**initial,"id":pretender_id,
                                                            "time":{**initial["time"],"created":claimed_creation}},
                                                    "messages":[],"location":{"directory":str(B)}}), B, "build")
        pretender_event = listener.until("session.created", pretender_id)
        created(pretender_event, pretender, B)
        assert pretender["time"]["created"] == claimed_creation >= epoch
        assert pretender_event["created"] >= epoch
        # A reused ID is a different incarnation after deletion.
        request("delete-fresh", "DELETE", f"/api/session/{fresh['id']}", status=204)
        listener.until("session.deleted", fresh["id"])
        request("get-deleted", "GET", f"/api/session/{fresh['id']}", status=404)
        replacement = assert_session(create("recreate-deleted-id", "replacement", B, session_id=fresh["id"]), B)
        reborn = listener.until("session.created", replacement["id"])
        created(reborn, replacement, B)
        assert replacement["id"] == fresh["id"] and reborn["id"] != born["id"]
        assert reborn["durable"]["aggregateID"] == born["durable"]["aggregateID"]
        assert reborn["durable"]["seq"] == born["durable"]["seq"] == 0
        print("Epoch", epoch, "persisted origin time", old["time"]["created"],
              "fresh event time", born["created"], "import event time", imported_event["created"],
              "untrusted imported origin time", pretender["time"]["created"])

for d in (A, B):
    assert command("git", "-C", str(d), "status", "--porcelain=v1") == ""
print("PASS", version, "server identity/default, explicit create/child/list, resumed vs fresh, and import control")

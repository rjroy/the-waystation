"""Drive a real OpenCode TUI in a private tmux PTY. Run inside the test sandbox."""

import json
import os
from base64 import b64encode
from contextlib import contextmanager
from http.client import HTTPConnection
from pathlib import Path
from shlex import join
from subprocess import DEVNULL, STDOUT, Popen, TimeoutExpired, run
from time import monotonic, sleep
from urllib.parse import urlencode, urlsplit
import sys


def wait_for(read, predicate, label, seconds=12):
    deadline = monotonic() + seconds
    value = read()
    while not predicate(value) and monotonic() < deadline:
        sleep(0.05)
        value = read()
    assert predicate(value), f"{label} was not observed:\n{value}"
    return value


class Host:
    def __init__(self, fixture, binary, installed):
        self.fixture = fixture
        self.binary = binary
        self.installed = installed
        self.origin = fixture / "alpha"
        self.socket = fixture / "tmux.sock"
        self.log = fixture / "server.log"
        self.panes = 0
        self.client_env = dict(os.environ)
        del self.client_env["WAYSTATION_STORE"]

    @contextmanager
    def authority(self):
        log = self.fixture / "authority.log"
        command = ["/usr/bin/node", "/tui/authority.mjs", str(self.fixture), self.installed]
        with log.open("wb") as output, Popen(command, cwd=self.origin, stdin=DEVNULL, stdout=output, stderr=STDOUT) as authority:
            try:
                def address():
                    for line in log.read_text().splitlines():
                        if line.startswith('{"url":'):
                            return json.loads(line)
                    assert authority.poll() is None, log.read_text()

                config = wait_for(address, bool, "Waystation HTTPS authority")
                self.client_env["WAYSTATION_URL"] = config["url"]
                self.client_env["NODE_EXTRA_CA_CERTS"] = config["caFile"]
                yield
            finally:
                authority.terminate()
                try:
                    authority.wait(timeout=5)
                except TimeoutExpired:
                    authority.kill()

    @contextmanager
    def running(self):
        with self.log.open("wb") as server_log, Popen(
            [self.binary, "serve", "--hostname", "127.0.0.1", "--port", "0",
             "--print-logs", "--log-level", "debug"],
            cwd=self.origin, env=self.client_env, stdin=DEVNULL, stdout=server_log, stderr=STDOUT,
        ) as server:
            try:
                def server_address():
                    for line in self.log.read_text().splitlines():
                        if line.startswith("server listening on "):
                            return line.removeprefix("server listening on ")
                    return ""

                self.address = wait_for(server_address, bool, "loopback server address")
                assert urlsplit(self.address).hostname == "127.0.0.1", self.address
                yield self
            finally:
                self.tmux("kill-server", check=False)
                server.terminate()
                try:
                    server.wait(timeout=5)
                except TimeoutExpired:
                    server.kill()

    def request(self, method, path, payload=None):
        port = urlsplit(self.address).port
        conn = HTTPConnection("127.0.0.1", port, timeout=8)
        credential = b64encode(f"opencode:{os.environ['OPENCODE_PASSWORD']}".encode()).decode()
        headers = {"Authorization": f"Basic {credential}"}
        if payload is not None:
            headers["Content-Type"] = "application/json"
        try:
            conn.request(method, path, body=json.dumps(payload) if payload is not None else None, headers=headers)
            response = conn.getresponse()
            raw = response.read()
            return response.status, json.loads(raw)
        finally:
            conn.close()

    def session(self, directory, title):
        status, body = self.request("POST", "/api/session", {"title": title, "location": {"directory": str(directory)}})
        assert status == 200, (status, body)
        assert body["data"]["location"]["directory"] == str(directory), body
        return body["data"]["id"]

    def rpc(self, rpc_id, method, session_id, directory, **input):
        query = urlencode({"location[directory]": str(directory)})
        return self.request("POST", f"/api/rpc/{rpc_id}/{method}?{query}", {
            "input": {**input, "sessionID": session_id},
        })

    def store_process(self, cwd, operation, *args):
        command = ["/usr/bin/node", "/tui/store-fixture.mjs", self.installed, operation, *args]
        result = run(command, cwd=cwd, capture_output=True, text=True, timeout=12)
        assert result.returncode == 0, (command, result.stdout, result.stderr)
        return json.loads(result.stdout)

    def tmux(self, *args, check=True):
        command = ["tmux", "-S", str(self.socket), "-f", "/dev/null", *map(str, args)]
        result = run(command, capture_output=True, text=True, cwd=self.origin, env=self.client_env, timeout=10)
        if check:
            assert result.returncode == 0, f"{command}: {result.stderr}"
        return result.stdout

    @contextmanager
    def terminal(self, session_id, *, width=132, height=36, overrides=None):
        self.panes += 1
        name = f"fixture-{self.panes}"
        overrides = overrides or {}
        env_args = ["env", *[f"--unset={key}" for key, value in overrides.items() if value is None],
                    *[f"{key}={value}" for key, value in overrides.items() if value is not None]]
        self.tmux("new-session", "-d", "-s", name, "-x", width, "-y", height, "-c", self.origin,
                  join([*env_args, self.binary, "--server", self.address, "--session", session_id, str(self.origin)]))
        terminal = Terminal(self, name)
        try:
            yield terminal
        finally:
            terminal.capture("last")
            self.tmux("kill-session", "-t", name, check=False)


class Terminal:
    def __init__(self, host, name):
        self.host = host
        self.name = name

    def capture(self, label=None):
        frame = self.host.tmux("capture-pane", "-p", "-t", self.name, check=False)
        if label:
            (self.host.fixture / f"{self.name}-{label}.screen").write_text(frame)
        return frame

    def wait(self, label, text=None, predicate=None, seconds=12):
        if predicate is None:
            predicate = lambda frame: text in frame
        try:
            frame = wait_for(self.capture, predicate, label, seconds)
        finally:
            self.capture(label)
        return frame

    def key(self, *keys):
        self.host.tmux("send-keys", "-t", self.name, *keys)

    def identity(self):
        return self.host.tmux("display-message", "-p", "-t", self.name, "#{pane_id} #{pane_pid}").strip()

    def text(self, text):
        self.host.tmux("send-keys", "-t", self.name, "-l", text)

    def slash(self, command):
        self.text(f"/{command}")
        # The slash appears once in the composer and once in its completion
        # menu. Never submit unmatched text as a prompt, even on the red run.
        self.wait(f"{command}-completion", predicate=lambda frame: frame.count(f"/{command}") >= 2)
        self.key("Enter")


def probe(host):
    beta = host.fixture / "beta"
    session_id = host.session(beta, "Probe session B")
    for width, presentation in [(132, "panel"), (70, "fullscreen")]:
        with host.terminal(session_id, width=width) as terminal:
            terminal.wait("session-ready", "Probe session B")
            if width == 132:
                terminal.wait("sidebar", "Sidebar probe")
            terminal.slash("work-probe")
            expected = f"RPC OK beta {session_id} setup=beta"
            screen = terminal.wait("rpc-rendered", expected)
            assert f"Probe view: {presentation}" in screen, screen
    status, result = host.rpc("waystation-tui-contract-probe", "work", session_id, beta)
    assert status == 200, (status, result)
    assert result["output"] == {"sessionID": session_id, "directory": str(beta), "setupDirectory": str(beta)}, result
    wrong_status, wrong_result = host.rpc("waystation-tui-contract-probe", "work", session_id, host.origin)
    assert wrong_status == 400 and wrong_result.get("type") == "location_mismatch", (wrong_status, wrong_result)
    assert "output" not in wrong_result, wrong_result
    (host.fixture / "probe-rpc.json").write_text(json.dumps({
        "matched": {"status": status, "response": result},
        "mismatched": {"status": wrong_status, "response": wrong_result},
    }, indent=2) + "\n")
    print("Observed sidebar and session panel/fullscreen; TUI rendered the session-scoped RPC result.")


def main():
    fixture = Path(sys.argv[1])
    host = Host(fixture, sys.argv[2], sys.argv[4])
    if sys.argv[3] == "probe":
        with host.running():
            probe(host)
    else:
        with host.authority(), host.running():
            if sys.argv[3] == "switch":
                from switch import switch
                switch(host)
            elif sys.argv[3] == "selection":
                from selection import selection
                selection(host)
            else:
                from work import work
                work(host, sys.argv[5])


if __name__ == "__main__":
    main()

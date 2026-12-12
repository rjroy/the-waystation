"""Check the actual TUI's selection reporter, not just the server RPC."""

import json
import ssl
from contextlib import closing, contextmanager
from http.client import HTTPSConnection
from socket import AF_UNIX, SOCK_STREAM, socket
from socketserver import BaseRequestHandler, StreamRequestHandler, UnixStreamServer
from threading import Event, Thread
from time import monotonic, sleep
from urllib.parse import urlsplit

from terminal import wait_for


@contextmanager
def native_terminal_identity(socket):
    class Identity(StreamRequestHandler):
        def handle(self):
            self.request.settimeout(3)
            hello = json.loads(self.rfile.readline())
            assert hello["method"] == "hello", hello
            self.respond(hello, {"generation": 1, "framed": False, "core": {"id": "fixture-core"}})
            lookup = json.loads(self.rfile.readline())
            assert lookup["method"] == "terminal.get", lookup
            self.respond(lookup, {"address": lookup["params"]["terminal"], "state": "live"})

        def respond(self, request, result):
            self.wfile.write((json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}) + "\n").encode())

    with UnixStreamServer(str(socket), Identity) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            yield
        finally:
            server.shutdown()
            thread.join()


@contextmanager
def legacy_socket_probe(path):
    connected = Event()

    class Probe(BaseRequestHandler):
        def handle(self):
            connected.set()

    with UnixStreamServer(str(path), Probe) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            # Prove this listener records a real connection even if no bytes
            # are sent. An attempted application connection must fail the test.
            with socket(AF_UNIX, SOCK_STREAM) as client:
                client.connect(str(path))
            assert connected.wait(2), "legacy socket probe did not observe its positive control"
            connected.clear()
            yield connected
        finally:
            server.shutdown()
            thread.join()


def selection(host):
    origin = urlsplit(host.client_env["WAYSTATION_URL"])
    tls = ssl.create_default_context(cafile=host.client_env["NODE_EXTRA_CA_CERTS"])
    herdr = host.fixture / "identity.sock"
    session_id = host.session(host.origin, "Selection transport session")

    def lookup(terminal_id):
        with closing(HTTPSConnection(origin.hostname, origin.port, timeout=5, context=tls)) as connection:
            connection.request("POST", "/v1/selection/lookup", json.dumps({
                "project": "alpha", "coreId": "fixture-core", "terminalId": terminal_id,
            }), {"Content-Type": "application/json"})
            response = connection.getresponse()
            data = json.loads(response.read())
            assert response.status == 200, data
            return data["selection"]

    base = {"WAYSTATION_SELECTION": "1", "WAYSTATION_PROJECT": "alpha", "HC_TERMINAL_SOCKET": str(herdr)}
    legacy = host.fixture / "legacy-service.sock"
    with native_terminal_identity(herdr), legacy_socket_probe(legacy) as legacy_connected:
        with host.terminal(session_id, overrides={**base, "HC_TERMINAL_ID": "https"}) as terminal:
            terminal.wait("verified-selection-session", "Selection transport session")
            observed = wait_for(lambda: lookup("https"), bool, "verified HTTPS selection")
            assert observed == {"project": "alpha", "coreId": "fixture-core", "terminalId": "https",
                                "sessionId": session_id}, observed

        for terminal_id, settings in [
            ("socket-only", {"WAYSTATION_URL": None, "WAYSTATION_SOCKET": str(legacy)}),
            ("conflict", {"WAYSTATION_SOCKET": str(legacy)}),
            ("local-mode", {"WAYSTATION_MODE": "local"}),
            ("untrusted-tls", {"NODE_EXTRA_CA_CERTS": None, "NODE_TLS_REJECT_UNAUTHORIZED": "0"}),
        ]:
            with host.terminal(session_id, overrides={**base, **settings, "HC_TERMINAL_ID": terminal_id}) as terminal:
                terminal.wait(f"{terminal_id}-session", "Selection transport session")
                deadline = monotonic() + 2
                while monotonic() < deadline:
                    assert not legacy_connected.is_set(), f"{terminal_id} accessed the legacy service socket"
                    assert lookup(terminal_id) is None, f"{terminal_id} published a selection"
                    sleep(0.1)
        assert not legacy_connected.is_set(), "TUI accessed the legacy service socket during cleanup"

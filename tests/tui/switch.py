"""Exercise a blocked read across a real session-tab change in one PTY."""

import fcntl
import json
import os
import re
from contextlib import contextmanager
from pathlib import Path
from shlex import quote

from terminal import wait_for
from work import store_bytes


@contextmanager
def hold_store(host):
    lock_path = host.fixture / ".store.waystation.lock"
    with lock_path.open("r+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        st = os.fstat(lock.fileno())
        kernel_key = f"{os.major(st.st_dev):02x}:{os.minor(st.st_dev):02x}:{st.st_ino}"

        def wait_for_reader():
            def blocked():
                return next((line for line in Path("/proc/locks").read_text().splitlines()
                             if " -> " in line and kernel_key in line.split()), "")

            return wait_for(blocked, bool, "work reader waiting on the external store lock", seconds=3)

        yield wait_for_reader


def active(frame, project):
    # Compare the session status path, not the tab labels: both tabs should
    # stay visible after a switch, and selecting a tab changes the status path.
    return any(re.search(rf"/{project}:[^\s]+", line) for line in frame.splitlines()[-5:])


def switch(host):
    alpha_title, beta_title = "Race Alpha", "Race Beta"
    alpha_dir, beta_dir = host.fixture / "alpha", host.fixture / "beta"
    alpha_id = host.session(alpha_dir, alpha_title)
    beta_id = host.session(beta_dir, beta_title)
    before = store_bytes(host)
    evidence = {
        "alpha": {"sessionID": alpha_id, "directory": str(alpha_dir)},
        "beta": {"sessionID": beta_id, "directory": str(beta_dir)},
    }
    with host.terminal(alpha_id, width=156, height=40) as terminal:
        def pane_identity():
            return host.tmux("display-message", "-p", "-t", terminal.name, "#{pane_id} #{pane_pid}").strip()

        evidence["pane"] = pane_identity()
        terminal.wait("alpha-before", predicate=lambda frame: active(frame, "alpha") and "alpha-100" in frame)
        terminal.key("C-x", "l")
        picker = terminal.wait("session-picker", predicate=lambda frame: "Search sessions" in frame)
        if beta_title not in picker:
            terminal.wait("project-scoped-picker", "all projects ctrl+a")
            terminal.key("C-a")
            terminal.wait("all-projects-session-picker", beta_title)
        terminal.text(beta_title)
        terminal.wait("picker-beta-result", predicate=lambda frame: frame.count(beta_title) >= 2)
        terminal.key("Enter")
        terminal.wait("beta-tab-primed", predicate=lambda frame: active(frame, "beta") and "Ready 1" in frame)
        terminal.key("M-Up")
        terminal.wait("alpha-tab-returned", predicate=lambda frame: active(frame, "alpha") and "alpha-100" in frame)

        with hold_store(host) as reader:
            terminal.slash("waystation-work")
            terminal.wait("alpha-work-pending", "Loading work…", seconds=3)
            evidence["blockedReader"] = reader()
            terminal.key("M-Down")
            frame = terminal.wait("beta-selected-while-alpha-blocked",
                                  predicate=lambda frame: active(frame, "beta"), seconds=3)
            assert "alpha-100" not in frame, frame

            # Record the PTY byte stream, not just the final frame, to catch a
            # briefly painted Alpha issue before a later Beta update overwrites it.
            stream = host.fixture / "beta-after-switch.ansi"
            host.tmux("pipe-pane", "-O", "-t", terminal.name, f"cat > {quote(str(stream))}")
            wait_for(stream.exists, bool, "post-switch PTY capture started", seconds=2)
            terminal.slash("waystation-work")
            terminal.wait("beta-work-pending", predicate=lambda frame: "Loading work…" in frame and "Esc close" in frame, seconds=3)

        frame = terminal.wait("beta-work-after-unlock", "beta-101")
        assert active(frame, "beta") and "beta-110" in frame and "alpha-" not in frame, frame
        output = wait_for(stream.read_bytes, lambda raw: b"beta-101" in raw, "Beta issue in post-switch PTY stream")
        assert not re.search(rb"alpha-\d{3}", output), "Alpha work was painted after selecting Beta"
        assert pane_identity() == evidence["pane"], "the session switch did not stay in one pane"
        host.tmux("pipe-pane", "-t", terminal.name)
        evidence["betaRendered"] = ["beta-110", "beta-101"]
    assert store_bytes(host) == before, "switching while a work query was pending changed the fixture store"
    (host.fixture / "switch-evidence.json").write_text(json.dumps(evidence, indent=2) + "\n")
    print("Switched tabs in one live terminal while Alpha work was blocked; Beta rendered only Beta work after unlock.")

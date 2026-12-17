"""User-facing work list acceptance against the packed production plugin."""

import json
import re
from time import monotonic, sleep


IN_PROGRESS = [("alpha-100", "P3", "Paused task"), ("alpha-110", "P2", "Ongoing task")]
READY = [
    ("alpha-080", "P1", "Earlier tied task"),
    ("alpha-090", "P1", "First tied task"),
    ("alpha-060", "P2", "Second priority"),
    ("alpha-040", "P3", "Third priority"),
    ("alpha-020", "P4", "Fourth priority"),
    ("alpha-010", None, "No priority"),
]


def store_bytes(host):
    store = host.fixture / "store"
    return {path.relative_to(store): path.read_bytes() for path in store.rglob("*") if path.is_file()}


def rows(frame, heading, expected):
    start = re.search(rf"\b{heading}\b", frame, re.IGNORECASE)
    assert start, f"missing {heading} heading:\n{frame}"
    previous = start.start()
    for issue_id, priority, title in expected:
        line = re.search(rf"^.*\b{issue_id}\b.*$", frame, re.MULTILINE)
        assert line and line.start() > previous, f"{issue_id} missing or out of order after {heading}:\n{frame}"
        assert title in line[0], f"missing title for {issue_id}:\n{frame}"
        shown_priority = re.search(r"\bP[1-4]\b", line[0])
        assert (shown_priority[0] if shown_priority else None) == priority, f"incorrect priority for {issue_id}:\n{frame}"
        previous = line.start()
    return start.start(), previous


def open_list(terminal, title, final_row):
    terminal.wait("session-ready", title)
    terminal.slash("waystation-work")
    return terminal.wait("work-list", final_row)


def wait_project_sidebar(terminal, label):
    line = re.compile(rf"(?:^| {{2,}}){re.escape(label)} *$", re.MULTILINE)
    terminal.wait("project-sidebar", predicate=lambda frame: bool(line.search(frame)))


def assert_alpha_frame(frame, expected_ready, blocked):
    _, progress_end = rows(frame, "In progress", IN_PROGRESS)
    ready_start, _ = rows(frame, "Ready", expected_ready)
    assert progress_end < ready_start, frame
    paused = next(line for line in frame.splitlines() if "alpha-100" in line)
    ongoing = next(line for line in frame.splitlines() if "alpha-110" in line)
    assert bool(re.search(r"\bBlocked\b", paused, re.IGNORECASE)) == blocked, frame
    assert not re.search(r"\bBlocked\b", ongoing, re.IGNORECASE), frame
    for hidden in ["alpha-130", "beta-101", "beta-110"]:
        assert hidden not in frame, f"out-of-scope issue {hidden}:\n{frame}"
    ready_ids = re.findall(r"\b(?:alpha|beta)-[a-z0-9]{3}\b", frame[ready_start:])
    assert ready_ids == [item[0] for item in expected_ready], frame
    return ready_ids


def blocker_refresh(host, terminal, beta_id, initial_frame):
    pane = terminal.identity()
    alpha = host.fixture / "alpha-linked"
    beta = host.fixture / "beta"
    newly_ready = [*READY[:2], ("alpha-120", "P1", "Waiting task"), *READY[2:]]
    frames = []

    def verify(frame, expected_ready, blocked, writer=None):
        query = host.store_process(alpha, "work")
        assert query["project"] == "alpha", query
        assert query["inProgress"] == [{"id": "alpha-100", "blocked": blocked},
                                       {"id": "alpha-110", "blocked": False}], query
        visible = assert_alpha_frame(frame, expected_ready, blocked)
        assert visible == query["ready"], (visible, query)
        assert terminal.identity() == pane, "the PTY was replaced during refresh"
        frames.append({"writer": writer, "query": query, "visibleReady": visible})

    verify(initial_frame, READY, blocked=True)
    # Do not send any further keys, refresh command, restart, or route switch.
    # The production reader has to notice each independent writer itself.
    for status, expected, blocked in [("closed", newly_ready, False), ("open", READY, True)]:
        before = store_bytes(host)
        writer = host.store_process(beta, "update-blocker", beta_id, status)
        assert writer["pid"] != int(pane.split()[1]), writer
        assert writer["location"] == str(beta) and writer["sessionID"] == beta_id, writer
        after = store_bytes(host)
        changed = {path.as_posix() for path in before.keys() | after.keys() if before.get(path) != after.get(path)}
        assert changed == {"issues/beta-101.md"}, changed
        frame = terminal.wait(f"alpha-after-beta-{status}", predicate=lambda current: (
            "alpha-010" in current and ("alpha-120" not in current) == blocked
        ))
        verify(frame, expected, blocked, writer)
        assert store_bytes(host) == after, "refresh mutated the fixture store after the independent write"

    trace = {"pane": pane, "queryDirectory": str(alpha), "observations": frames}
    (host.fixture / "blocker-refresh.json").write_text(json.dumps(trace, indent=2) + "\n")


def alpha_work(host, session_id, beta_id, alpha_label):
    before = store_bytes(host)
    with host.terminal(session_id, width=132, height=42) as terminal:
        terminal.wait("session-ready", "Linked Alpha session")
        wait_project_sidebar(terminal, alpha_label)
        terminal.slash("waystation-work")
        frame = terminal.wait("work-list", "alpha-010")
        assert re.search(rf"\b{re.escape(alpha_label)} +· +Read only", frame), frame
        assert_alpha_frame(frame, READY, blocked=True)
        assert store_bytes(host) == before, "opening the work list changed the fixture store"

        # Enter on the first Ready issue, not an already in-progress one. A
        # claim-on-selection bug would change the Ready issue's stored bytes.
        # Opening this detail also fails if the display name replaces the project ID.
        terminal.key("Down", "Down", "Enter")
        detail = terminal.wait("read-only-details", "Notes for alpha-080.")
        for marker in ("alpha-080", "Still the description.", "Second note line."):
            assert marker in detail, detail
        status, response = host.rpc("waystation", "issue", session_id, host.fixture / "alpha-linked", id="alpha-080")
        assert status == 200, response
        assert response["output"]["description"] == "Description for alpha-080.\n<!-- waystation:notes -->\nStill the description."
        assert response["output"]["notes"] == "  Notes for alpha-080.\n\nSecond note line.  \n"
        assert store_bytes(host) == before, "opening details changed the fixture store"

        terminal.key("Escape")
        frame = terminal.wait("alpha-list-before-blocker-refresh", "alpha-010")
        blocker_refresh(host, terminal, beta_id, frame)


def detail_scroll_survives_poll(host, session_id):
    def visible_lines(frame):
        return [int(value) for value in re.findall(r"SCROLL-LINE-(\d{3})", frame)]

    with host.terminal(session_id, width=70, height=18) as terminal:
        open_list(terminal, "Linked Alpha session", "alpha-090")
        terminal.key("Down", "Down", "Down", "Enter")
        terminal.wait("scroll-detail-open", "SCROLL-LINE-001")
        terminal.key(*(["Down"] * 24))
        terminal.wait("scroll-detail-moved", predicate=lambda frame: (
            bool(visible_lines(frame)) and visible_lines(frame)[0] >= 10
        ))
        # Allow queued arrow keys to drain before measuring the viewport.
        sleep(0.3)
        before = terminal.capture("scroll-before-poll")
        expected = visible_lines(before)
        assert expected and expected[0] >= 10, before
        pane = terminal.identity()
        deadline = monotonic() + 7
        while monotonic() < deadline:
            sleep(0.1)
            frame = terminal.capture()
            assert visible_lines(frame) == expected, (
                f"detail scroll changed during automatic list polling: expected {expected}, "
                f"got {visible_lines(frame)}\n{frame}"
            )
            assert terminal.identity() == pane, "the PTY was replaced during automatic polling"
        terminal.capture("scroll-after-poll")


def other_projects(host, beta_id):
    # Keep the TUI launch directory and server origin at Alpha while selecting
    # a different real session. Narrow width must still expose both groups.
    with host.terminal(beta_id, width=70) as terminal:
        frame = open_list(terminal, "Beta session", "beta-101")
        _, progress_end = rows(frame, "In progress", [("beta-110", "P1", "Beta task")])
        ready_start, _ = rows(frame, "Ready", [("beta-101", "P2", "Remote blocker")])
        assert progress_end < ready_start and "alpha-" not in frame, frame

    empty_title = "Empty session"
    empty_id = host.session(host.fixture / "empty", empty_title)
    with host.terminal(empty_id) as terminal:
        terminal.wait("session-ready", empty_title)
        wait_project_sidebar(terminal, "empty")
        terminal.slash("waystation-work")
        frame = terminal.wait("empty-work-list", predicate=lambda frame: bool(
            re.search(r"No issues in progress", frame, re.IGNORECASE) and
            re.search(r"No ready issues", frame, re.IGNORECASE)
        ))
        assert re.search(r"\bempty +· +Read only", frame), frame
        assert "alpha-" not in frame and "beta-" not in frame, frame

    unlinked_title = "Unlinked session"
    unlinked_id = host.session(host.fixture / "unlinked", unlinked_title)
    with host.terminal(unlinked_id) as terminal:
        terminal.wait("session-ready", unlinked_title)
        terminal.wait("unlinked-project-sidebar", "No linked Waystation project")
        terminal.slash("waystation-work")
        frame = terminal.wait("unlinked-work-list", "No linked Waystation project for this session.")
        assert "Read only" not in frame, frame


def assert_rpc(host, alpha_id, beta_id):
    for session, directory, project, progress, ready in [
        (alpha_id, "alpha-linked", "alpha", IN_PROGRESS, READY),
        (beta_id, "beta", "beta", [("beta-110",)], [("beta-101",)]),
    ]:
        status, payload = host.rpc("waystation", "work", session, host.fixture / directory)
        assert status == 200, (status, payload)
        work = payload["output"]
        assert work["project"] == project, work
        assert [item["id"] for item in work["inProgress"]] == [item[0] for item in progress], work
        assert [item["id"] for item in work["ready"]] == [item[0] for item in ready], work

    status, payload = host.rpc("waystation", "work", beta_id, host.fixture / "alpha")
    response = payload.get("output", payload)
    assert not ({"project", "inProgress", "ready"} & response.keys()), (status, payload)
    error = response.get("error", response)
    assert status >= 400 or (isinstance(error, dict) and isinstance(error.get("type"), str)), (status, payload)


def work(host, alpha_label):
    alpha_id = host.session(host.fixture / "alpha-linked", "Linked Alpha session")
    beta_id = host.session(host.fixture / "beta", "Beta session")
    alpha_work(host, alpha_id, beta_id, alpha_label)
    detail_scroll_survives_poll(host, alpha_id)
    before = store_bytes(host)
    other_projects(host, beta_id)
    assert_rpc(host, alpha_id, beta_id)
    assert store_bytes(host) == before, "reading the work list changed the fixture store"
    print("Observed scoped work, grouped priority order, live cross-project blocker refresh, exact read-only details, narrow and empty views, and mismatched RPC refusal.")

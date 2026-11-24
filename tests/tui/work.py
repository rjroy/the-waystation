"""User-facing work list acceptance against the packed production plugin."""

import re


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
    terminal.slash("projman-work")
    return terminal.wait("work-list", final_row)


def alpha_work(host, session_id):
    with host.terminal(session_id, width=132, height=42) as terminal:
        frame = open_list(terminal, "Linked Alpha session", "alpha-010")
        _, progress_end = rows(frame, "In progress", IN_PROGRESS)
        ready_start, _ = rows(frame, "Ready", READY)
        assert progress_end < ready_start, frame
        blocked = next(line for line in frame.splitlines() if "alpha-100" in line)
        ongoing = next(line for line in frame.splitlines() if "alpha-110" in line)
        assert re.search(r"\bBlocked\b", blocked, re.IGNORECASE), frame
        assert not re.search(r"\bBlocked\b", ongoing, re.IGNORECASE), frame
        for hidden in ["alpha-120", "alpha-130", "beta-101", "beta-110"]:
            assert hidden not in frame, f"out-of-scope issue {hidden}:\n{frame}"

        # Enter on the first Ready issue, not an already in-progress one. A
        # claim-on-selection bug would change the Ready issue's stored bytes.
        before = store_bytes(host)
        terminal.key("Down", "Down", "Enter")
        detail = terminal.wait("read-only-details", "Notes for alpha-080.")
        assert "alpha-080" in detail, detail
        assert store_bytes(host) == before, "opening details changed the fixture store"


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
    with host.terminal(empty_id, width=70) as terminal:
        terminal.wait("session-ready", empty_title)
        terminal.slash("projman-work")
        frame = terminal.wait("empty-work-list", predicate=lambda frame: bool(
            re.search(r"No issues in progress", frame, re.IGNORECASE) and
            re.search(r"No ready issues", frame, re.IGNORECASE)
        ))
        assert "alpha-" not in frame and "beta-" not in frame, frame


def assert_rpc(host, alpha_id, beta_id):
    for session, directory, project, progress, ready in [
        (alpha_id, "alpha-linked", "alpha", IN_PROGRESS, READY),
        (beta_id, "beta", "beta", [("beta-110",)], [("beta-101",)]),
    ]:
        status, payload = host.rpc("projman", "work", session, host.fixture / directory)
        assert status == 200, (status, payload)
        work = payload["output"]
        assert work["project"] == project, work
        assert [item["id"] for item in work["inProgress"]] == [item[0] for item in progress], work
        assert [item["id"] for item in work["ready"]] == [item[0] for item in ready], work

    status, payload = host.rpc("projman", "work", beta_id, host.fixture / "alpha")
    response = payload.get("output", payload)
    assert not ({"project", "inProgress", "ready"} & response.keys()), (status, payload)
    error = response.get("error", response)
    assert status >= 400 or (isinstance(error, dict) and isinstance(error.get("type"), str)), (status, payload)


def work(host):
    alpha_id = host.session(host.fixture / "alpha-linked", "Linked Alpha session")
    beta_id = host.session(host.fixture / "beta", "Beta session")
    before = store_bytes(host)
    alpha_work(host, alpha_id)
    other_projects(host, beta_id)
    assert_rpc(host, alpha_id, beta_id)
    assert store_bytes(host) == before, "reading the work list changed the fixture store"
    print("Observed scoped work, grouped priority order, blocked state, read-only details, narrow and empty views, and mismatched RPC refusal.")

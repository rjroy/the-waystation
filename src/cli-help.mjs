export const cliHelp = `NAME
    waystation: manage project stores and query the Waystation service.

SYNOPSIS
    waystation
    waystation --help
    waystation -h
    waystation help
    waystation init
    waystation register <id> <repository> [--name <display-name>]
    waystation set-project-name <id> <display-name>
    waystation rename-project <old-id> <new-id> [--name <display-name>]
    waystation refresh-repository <id>
    waystation setup
    waystation doctor
    waystation selection --core <native-id> --terminal <native-id>
    waystation service wick latest [--project <slug>]
    waystation service wick latest --repository <identity>
    waystation service wick issue --id <issue-id> [--project <slug>]
    waystation service wick issue --id <issue-id> --repository <identity> --expected-project <slug>
    waystation issue list [--project <slug>] [--status <status>] [--priority <priority>] [--all] [--json]
    waystation issue --help
    waystation issue list --help
    waystation creation list
    waystation creation identify --folder <absolute-folder> [--machine <alias>] [--system-id <id>]
    waystation creation remember --folder <absolute-folder> [--machine <alias>] [--system-id <id>]
    waystation creation resolve <project> <system-id> [--folder <absolute-folder>]
    waystation observation [<observation-options>] projects
    waystation observation [<observation-options>] overview
    waystation observation [<observation-options>] list --project <slug>
    waystation observation [<observation-options>] get --project <slug> --id <issue-id>
    waystation observation [<observation-options>] create --project <slug> --text <text>
    waystation observation [<observation-options>] patch --project <slug> --id <issue-id> --revision <revision> [--text <text>] [--status <status>]

COMMANDS
    Help
        With no arguments, print this help. The aliases help, --help and
        -h do the same, even with no store or service configured. The
        issue and issue list commands also accept these three help aliases.

    Local store administration
        Set WAYSTATION_STORE to the absolute data directory. These commands
        require local authority and cannot run with WAYSTATION_MODE=service.

        init
            Initialize a new store. Its parent directory must already exist.
        register <id> <repository> [--name <display-name>]
            Register the local Git checkout and record its GitHub identity
            when available. Omit --name to use the project ID as its name.
        set-project-name <id> <display-name>
            Set the display name without changing the ID. Accepts an alias.
        rename-project <old-id> <new-id> [--name <display-name>]
            Change the project ID, migrate issue references and retain the
            old ID as an alias. Omit --name to keep the display name.
        refresh-repository <id>
            Update the registered project's GitHub identity from its origin.
        setup
            Install or refresh the managed Waystation instructions in the
            AGENTS.md files for registered repositories.
        doctor
            Check store integrity and issued-ID history without writing.
            Use the store's full Git checkout for the history check.

        Project IDs use 1 to 252 ASCII letters or digits, are normalized
        to lowercase and cannot be global. Display names must be nonblank,
        1 to 256 bytes, with no control characters. Quote names with spaces.

    Service commands
        Set WAYSTATION_URL to an HTTPS origin without credentials, path,
        query or fragment. Leave WAYSTATION_MODE unset or set it to service.
        WAYSTATION_PROJECT can pin a command to a registered project.
        A <slug> is lowercase ASCII letters and digits, excluding global.
        A native ID or alias uses 1 to 128 ASCII letters, digits, underscores
        or hyphens. An issue ID looks like alpha-001 or alpha-001.2.

    Selection
        selection --core <native-id> --terminal <native-id>
            Look up the selected Herdr session for the core and terminal.
            Requires WAYSTATION_PROJECT in the client environment. Set
            WAYSTATION_SELECTION=1 on the service host to enable lookup.
            Neither ID may start with a hyphen.
            Returns JSON with a selection or null if there is none.

    Wick
        service wick latest
            Return the project's latest Wick answer and its status as JSON.
        service wick issue --id <issue-id>
            Return issue details as JSON. --id is required for issue and
            not accepted by latest.

        Use --project <slug> or --repository <identity>, not both.
        If neither is specified, use the WAYSTATION_PROJECT pin. A pin
        cannot be combined with --repository. The repository identity is
        lowercase github.com/<owner>/<repo>, without a .git suffix.
        --expected-project <slug> is required with issue --repository and
        not allowed otherwise. It checks that the repository resolves to
        the intended project.

    Issues
        issue list
            List issues in a project. --project <slug> selects it explicitly;
            otherwise use WAYSTATION_PROJECT or the current GitHub checkout.
            By default, list open and in-progress issues. --all also includes
            closed issues. --status accepts open, in-progress or closed
            and takes precedence over --all.
            --priority accepts P1, P2, P3 or P4. --json returns JSON instead
            of tab-separated rows.

    Creation checkouts
        creation list
            List saved checkouts, limited to WAYSTATION_PROJECT if set.
        creation identify --folder <absolute-folder>
            Inspect a checkout and identify its registered GitHub project.
        creation remember --folder <absolute-folder>
            Verify a checkout and save its location for that project and core.
        creation resolve <project> <system-id>
            Resolve a saved checkout for a project slug and Herdr core ID
            and verify it. Pass --folder to match the saved location, which
            can be a subdirectory of the checkout. Use it to disambiguate
            multiple saved folders for the same project and core.

        For identify and remember, --machine <alias> routes inspection to
        a connected, non-temporary Herdr machine; omit it for the local
        core. --system-id <id> verifies that the selected route reaches
        the specified core. Use an absolute POSIX or drive-letter Windows
        path appropriate to the target machine (up to 4096 characters).
        Creation commands return JSON.

    Observations
        observation projects
            List registered projects, or just the pinned project.
        observation overview
            Show an observation preview and total, limited to the pinned
            project if set.
        observation list --project <slug>
            List the project's observations.
        observation get --project <slug> --id <issue-id>
            Get an observation and its revision. Use a three-character issue
            suffix, optionally followed by child numbers, as in alpha-001.2.
        observation create --project <slug> --text <text>
            File a new observation.
        observation patch --project <slug> --id <issue-id> --revision <revision>
            Update the observation at its current revision (64 lowercase
            hexadecimal digits). Use --text to replace its text, --status
            open to promote it to an issue, or --status closed to close it.
            Pass --text, --status, or both.

        Use nonblank, single-line text without control characters. Quote
        text with spaces. List, get, create and patch require --project.
        It must match any service project pin. Create and patch require a pin.

        Put <observation-options> before the operation:
          --format summary            Return only summary fields where
                                      applicable. Output is always JSON.
          --service-url <https-origin>
          --service-project <slug>    Supply both together to configure the
                                      connection and pin; they must agree
                                      with any existing service settings.`;

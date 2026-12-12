"""Extract the Waystation release format into a new private directory."""

import gzip
from pathlib import Path
import shutil
import sys
import tarfile
import tempfile
import zlib


ROOTS = {("app",), ("herdr",)}
MAX_BYTES = 512 * 1024 * 1024
MAX_MEMBERS = 100_000
CHUNK = 1024 * 1024


def require(condition, message):
    if not condition:
        raise ValueError(message)


def literal(text):
    return text.isprintable() and "\\" not in text


def decompress(source, output):
    size = 0
    with gzip.open(source, "rb") as compressed:
        while chunk := compressed.read(CHUNK):
            size += len(chunk)
            require(size <= MAX_BYTES, "Expanded release archive exceeds 512 MiB.")
            output.write(chunk)
    output.seek(0)
    return size


def check_link(path, member, entries):
    target = member.linkname
    require(
        path[:2] == ("app", "node_modules") and len(path) > 2
        and target and literal(target) and not target.startswith("/"),
        f"Only relative npm links are allowed: {'/'.join(path)}",
    )
    location = list(path[:-1])
    remaining = target.split("/")
    traversals = 1
    while remaining:
        component, *remaining = remaining
        if component in ("", "."):
            continue
        if component == "..":
            require(len(location) > 1, "Archive link leaves the app tree.")
            location.pop()
            continue
        entry = entries.get((*location, component))
        require(entry is not None, "Archive link has a missing target.")
        if entry.issym():
            traversals += 1
            require(traversals <= 40, "Archive link chain is cyclic or too long.")
            require(
                entry.linkname and literal(entry.linkname) and not entry.linkname.startswith("/"),
                "Archive link has an invalid target.",
            )
            remaining = entry.linkname.split("/") + remaining
        else:
            require(not remaining or entry.isdir(), "Archive link traverses a non-directory.")
            location.append(component)


def inventory(archive, data, tar_size):
    entries = {}
    roots = set()
    for member in archive:
        require(len(entries) < MAX_MEMBERS, "Release archive contains too many entries.")
        path = tuple(member.name.split("/"))
        require(
            literal(member.name) and path[:1] in ROOTS
            and not any(part in ("", ".", "..") for part in path),
            "Archive paths must be literal paths under app/ or herdr/.",
        )
        require(path not in entries, f"Duplicate archive entry: {member.name}")
        if len(path) == 1:
            require(member.isdir(), "Archive roots must be directories.")
            roots.add(path)
        require(
            member.type in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE, tarfile.SYMTYPE)
            and member.sparse is None and 0 <= member.mode <= 0o777,
            f"Unsupported entry type or permissions: {member.name}",
        )
        if member.isfile():
            require(member.size >= 0 and member.mode & 0o400, f"Invalid regular file: {member.name}")
        else:
            require(member.size == 0, f"Unexpected data for non-file entry: {member.name}")
            if member.isdir():
                require(member.mode & 0o700 == 0o700, f"Inaccessible directory: {member.name}")
        entries[path] = member

    # tarfile can stop at an invalid header after a valid one. Require the
    # actual tar terminator and reject any nonzero contents after it.
    end = archive.offset
    require(tar_size - end >= 2 * tarfile.BLOCKSIZE, "Missing tar end-of-archive blocks.")
    data.seek(end)
    while block := data.read(CHUNK):
        require(not block.strip(b"\0"), "Unexpected bytes after the final tar entry.")
    require(roots == ROOTS, "Archive must include both app/ and herdr/ directories.")
    for path, member in entries.items():
        if len(path) > 1:
            parent = entries.get(path[:-1])
            require(parent is not None and parent.isdir(), f"Archive entry has no directory parent: {member.name}")
        if member.issym():
            check_link(path, member, entries)
    return entries


def extract(archive, entries, destination):
    destination.mkdir(mode=0o700)
    directories = [(path, entry) for path, entry in sorted(entries.items()) if entry.isdir()]
    for path, _entry in directories:
        destination.joinpath(*path).mkdir(mode=0o700)
    for path, entry in entries.items():
        if entry.isfile():
            output = destination.joinpath(*path)
            with archive.extractfile(entry) as contents, output.open("xb") as file:
                shutil.copyfileobj(contents, file, CHUNK)
            output.chmod(entry.mode)
    # Never follow archive-provided links while writing files or directories.
    for path, entry in entries.items():
        if entry.issym():
            destination.joinpath(*path).symlink_to(entry.linkname)
    for path, entry in reversed(directories):
        destination.joinpath(*path).chmod(entry.mode)


def main():
    source, destination = map(Path, sys.argv[1:])
    with tempfile.TemporaryFile(dir=destination.parent) as data:
        tar_size = decompress(source, data)
        with tarfile.open(fileobj=data, mode="r:") as archive:
            entries = inventory(archive, data, tar_size)
            extract(archive, entries, destination)


if __name__ == "__main__":
    try:
        main()
    except (OSError, EOFError, ValueError, tarfile.TarError, zlib.error, RecursionError) as error:
        sys.exit(f"Invalid release archive: {error}")

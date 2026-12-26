import { accessSync, constants, lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";

export class ArchiveError extends Error {}

export function isDay(day) {
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(day)) return false;
  const date = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
}

function isOwnerPrivate(stat) {
  return stat.uid === process.getuid() && (stat.mode & 0o077) === 0;
}

function requirePrivateDirectory(path, label) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || !isOwnerPrivate(stat) || realpathSync(path) !== path) {
    throw new ArchiveError(`${label} must be an existing, canonical owner-private directory, not a symlink.`);
  }
  accessSync(path, constants.W_OK);
}

export function archive(library, day, { check = false } = {}) {
  if (!isDay(day)) throw new ArchiveError("The edition day must be a valid YYYY-MM-DD date.");
  const archiveDir = join(library, "editions");
  requirePrivateDirectory(library, "The library");
  requirePrivateDirectory(archiveDir, "The editions directory");

  const latestLink = join(library, "latest.html");
  const linkStat = lstatSync(latestLink, { throwIfNoEntry: false });
  const names = readdirSync(archiveDir).sort();
  if (!linkStat) {
    if (names.length === 0) return { archiveDir, archiveFiles: [], latest: null };
    throw new ArchiveError("Restore latest.html before publishing into a nonempty archive.");
  }
  if (!linkStat.isSymbolicLink() || linkStat.uid !== process.getuid()) {
    throw new ArchiveError("Latest must be an owner-controlled relative symlink.");
  }
  const target = readlinkSync(latestLink);
  const latestDay = /^editions\/(\d{4}-\d{2}-\d{2})\.html$/u.exec(target)?.[1];
  if (!isDay(latestDay) || target !== `editions/${latestDay}.html`) {
    throw new ArchiveError("Latest must point to a dated file within editions.");
  }
  if (day < latestDay || (day === latestDay && !check)) {
    throw new ArchiveError("The edition date must be later than latest.");
  }
  if (day !== latestDay && names.includes(`${day}.html`)) {
    throw new ArchiveError("An edition already exists for that date.");
  }
  if (names.at(-1) !== `${latestDay}.html`) {
    throw new ArchiveError("Latest must name the newest dated file in editions.");
  }
  const archiveFiles = names.map((name) => {
    if (!name.endsWith(".html") || !isDay(name.slice(0, -5))) {
      throw new ArchiveError("The editions directory contains an unexpected entry.");
    }
    const path = join(archiveDir, name);
    const stat = lstatSync(path);
    if (!stat.isFile() || !isOwnerPrivate(stat) || stat.nlink !== 1 || !stat.size) {
      throw new ArchiveError("Editions must be nonempty owner-private regular files without other links.");
    }
    return path;
  });
  return { archiveDir, archiveFiles, latest: join(library, target) };
}

import { constants, readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeIssueBody } from "./issue-store.mjs";

export function workRow({ id, name, priority, blocked }) {
  return { id, name, priority, blocked };
}

// The caller holds the store lock and supplies a scoped work snapshot.
export function workIssue({ inProgress, ready }, store, id) {
  const item = inProgress.find((candidate) => candidate.id === id) ?? ready.find((candidate) => candidate.id === id);
  if (!item) return null;
  return workIssueDetail(store, item);
}

// The caller must authorize the record and hold the canonical store lock.
export function workIssueDetail(store, item) {
  const bytes = readFileSync(join(store, "issues", `${item.id}.md`), { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
  let body;
  if (item.description_bytes !== undefined || item.notes_bytes !== undefined) {
    body = decodeIssueBody(bytes, item);
  } else {
    const text = bytes.toString("utf8");
    const header = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(text);
    if (!header) throw new Error("The issue no longer has a valid header.");
    body = { description: text.slice(header[0].length).trim(), notes: "" };
  }
  return { ...workRow(item), status: item.status, ...body };
}

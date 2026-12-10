import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { stageMigration } from "./migration-stage.mjs";

function readExport(file) {
  const bytes = readFileSync(file);
  try {
    // Preserve a leading BOM, matching the previous readFileSync UTF-8 behavior.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("Export is not valid UTF-8; correct the source file before retrying");
  }
}

function argumentsForPreview(args) {
  if (args.length !== 3 || args[0] !== "--project" || !args[1] || !args[2] ||
      !/^[A-Za-z0-9]+$/.test(args[1]) ||
      args[1].toLowerCase() === "global") {
    throw new Error("Usage: waystation-migrate --project <project-slug> <export.jsonl>");
  }
  return { project: args[1].toLowerCase(), file: args[2] };
}

function parseExport(text) {
  let supported = false;
  JSON.parse("1", (_key, value, context) => {
    supported = context?.source === "1";
    return value;
  });
  if (!supported) throw new Error("This runtime must support JSON.parse reviver source context");
  const records = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    try {
      const prioritySources = new WeakMap();
      const value = JSON.parse(line, function (key, parsed, context) {
        if (key === "priority" && typeof parsed === "number") prioritySources.set(this, context.source);
        return parsed;
      });
      records.push({ value, line: index + 1, raw: line, prioritySource: value && typeof value === "object" ? prioritySources.get(value) : undefined });
    } catch {
      throw new Error(`Invalid JSON on line ${index + 1}`);
    }
  }
  return records;
}

// Compare the decimal token exactly, without rounding it through a Number.
function exactPriority(source) {
  if (typeof source !== "string") return undefined;
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
  if (!match) return undefined;
  const fraction = match[2] ?? "";
  const digits = (match[1] + fraction).replace(/^0+/, "");
  const significant = digits.replace(/0+$/, "");
  const exponent = Number(match[3] ?? "0");
  if (!Number.isSafeInteger(exponent) || !/^[1-4]$/.test(significant) ||
      exponent + digits.length - significant.length - fraction.length !== 0) return undefined;
  return significant;
}

function proposedIds(issues, project, parents) {
  const used = new Set();
  const ids = new Map();
  // Sort before allocation so collisions do not depend on export order.
  for (const id of [...issues.keys()].filter((id) => !parents.has(id)).sort()) {
    const hash = createHash("sha256").update(id).digest();
    let number = hash.readUInt32BE(0) % (36 ** 3);
    let candidate;
    for (let attempts = 0; attempts < 36 ** 3; attempts++) {
      candidate = `${project}-${number.toString(36).padStart(3, "0")}`;
      if (!used.has(candidate)) break;
      candidate = undefined;
      number = (number + 1) % (36 ** 3);
    }
    if (!candidate) throw new Error("Proposed ID namespace exhausted");
    used.add(candidate);
    ids.set(id, candidate);
  }
  const children = new Map();
  for (const [id, parent] of parents) {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(id);
  }
  const pending = [...ids.keys()];
  while (pending.length) {
    const parent = pending.pop();
    const siblings = (children.get(parent) ?? []).sort();
    for (const [index, id] of siblings.entries()) {
      ids.set(id, `${ids.get(parent)}.${index + 1}`);
      pending.push(id);
    }
  }
  return ids;
}

function preview(source, project) {
  const issues = new Map();
  const unmapped = [];
  const rawLines = new Map();
  const prioritySources = new Map();
  function hasUnsafeNumber(value) {
    if (typeof value === "number") return !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value));
    if (value && typeof value === "object") return Object.values(value).some(hasUnsafeNumber);
    return false;
  }
  const report = (id, field, value, reason, raw = rawLines.get(id), disposition) => {
    const detail = hasUnsafeNumber(value) ? `${reason}; parsed numeric value may be imprecise, consult source_line` : reason;
    unmapped.push({ original_id: id, field, value, reason: detail, source_line: raw,
      ...(disposition ? { disposition } : {}) });
  };
  for (const { value, line, raw, prioritySource } of source) {
    const object = value !== null && typeof value === "object" && !Array.isArray(value);
    const id = object && typeof value.id === "string" && value.id ? value.id : `line:${line}`;
    if (!object || value._type !== "issue" || typeof value.id !== "string" || !value.id) {
      report(id, "record", value, "Unsupported record or missing issue ID", raw);
      continue;
    }
    if (issues.has(id)) throw new Error(`Duplicate issue ID ${id} on line ${line}`);
    rawLines.set(id, raw);
    prioritySources.set(id, prioritySource);
    issues.set(id, value);
  }
  // Only unambiguous, local parent edges may determine the ID hierarchy.
  const parents = new Map();
  for (const [id, issue] of issues) {
    if (!Array.isArray(issue.dependencies)) continue;
    const edges = issue.dependencies.filter((edge) => edge && typeof edge === "object" &&
      !Array.isArray(edge) && edge.type === "parent-child");
    if (edges.length === 1 && edges[0].issue_id === id &&
        typeof edges[0].depends_on_id === "string" &&
        issues.has(edges[0].depends_on_id) && edges[0].depends_on_id !== id) {
      parents.set(id, edges[0].depends_on_id);
    }
  }
  // Remove every edge in each cycle; descendants can still use the resulting roots.
  const done = new Set();
  for (const id of parents.keys()) {
    const path = [];
    const positions = new Map();
    let current = id;
    while (parents.has(current) && !done.has(current) && !positions.has(current)) {
      positions.set(current, path.length);
      path.push(current);
      current = parents.get(current);
    }
    if (positions.has(current)) {
      for (const member of path.slice(positions.get(current))) parents.delete(member);
    }
    for (const member of path) done.add(member);
  }
  const ids = proposedIds(issues, project, parents);
  const records = [];
  const handled = new Set(["_type", "id", "title", "description", "notes", "status", "priority", "issue_type", "dependencies"]);
  for (const [id, issue] of issues) {
    const record = { original_id: id, id: ids.get(id), project };
    for (const [sourceField, targetField] of [["title", "name"], ["description", "description"], ["notes", "notes"]]) {
      if (!Object.hasOwn(issue, sourceField)) {
        if (sourceField === "title") report(id, sourceField, null, "Required title is missing");
        continue;
      }
      if (sourceField === "title" && typeof issue[sourceField] === "string" && !issue[sourceField].trim()) {
        report(id, sourceField, issue[sourceField], "Required title is blank");
      } else if (typeof issue[sourceField] === "string") record[targetField] = issue[sourceField];
      else report(id, sourceField, issue[sourceField], "Expected text");
    }
    const statuses = { open: "open", in_progress: "in-progress", closed: "closed" };
    if (typeof issue.status === "string" && Object.hasOwn(statuses, issue.status)) record.status = statuses[issue.status];
    else report(id, "status", Object.hasOwn(issue, "status") ? issue.status : null,
      Object.hasOwn(issue, "status") ? "Status has no equivalent" : "Required status is missing");
    if (Object.hasOwn(issue, "priority")) {
      const priority = exactPriority(prioritySources.get(id));
      if (priority !== undefined) record.priority = `P${priority}`;
      else report(id, "priority", issue.priority, "Priority has no equivalent; consult source_line for the exact source value");
    }
    if (Object.hasOwn(issue, "issue_type")) {
      if (["epic", "task", "bug"].includes(issue.issue_type)) record.type = issue.issue_type;
      else report(id, "issue_type", issue.issue_type, "Type has no equivalent");
    }
    for (const [field, value] of Object.entries(issue)) {
      if (!handled.has(field)) report(id, field, value, "Field has no target equivalent");
    }
    records.push(record);
  }

  const byId = new Map(records.map((record) => [record.original_id, record]));
  const byProposedId = new Map(records.map((record) => [record.id, record]));
  function reaches(start, goal, kind) {
    const pending = [start];
    const seen = new Set();
    while (pending.length) {
      const current = pending.pop();
      if (current === goal) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      const item = byProposedId.get(current);
      if (kind === "parent-child" && item.parent) pending.push(item.parent);
      if (kind === "blocks" && item.blocked_by) pending.push(...item.blocked_by);
    }
    return false;
  }
  for (const [id, issue] of issues) {
    if (!Object.hasOwn(issue, "dependencies")) continue;
    if (!Array.isArray(issue.dependencies)) {
      report(id, "dependencies", issue.dependencies, "Expected dependency list");
      continue;
    }
    const record = byId.get(id);
    for (const [index, edge] of issue.dependencies.entries()) {
      const field = `dependencies[${index}]`;
      if (!edge || typeof edge !== "object" || Array.isArray(edge) ||
          edge.issue_id !== id || !ids.has(edge.depends_on_id) || edge.depends_on_id === id ||
          !["parent-child", "blocks"].includes(edge.type)) {
        report(id, field, edge, "Unsupported or unresolved dependency");
        continue;
      }
      const target = ids.get(edge.depends_on_id);
      if (edge.type === "parent-child" && parents.get(id) !== edge.depends_on_id) {
        report(id, field, edge, "Parent edge is ambiguous or part of a cycle");
        continue;
      }
      if (reaches(target, record.id, edge.type)) {
        report(id, field, edge, "Dependency would create a cycle");
        continue;
      }
      if (edge.type === "parent-child") {
        if (record.parent) {
          report(id, field, edge, "Multiple parent edges cannot be represented");
          continue;
        }
        record.parent = target;
      } else {
        record.blocked_by ??= [];
        if (record.blocked_by.includes(target)) {
          report(id, field, edge, "Duplicate blocker edge");
          continue;
        }
        record.blocked_by.push(target);
      }
      const extra = Object.fromEntries(Object.entries(edge).filter(([key]) => !["issue_id", "depends_on_id", "type"].includes(key)));
      if (Object.keys(extra).length) report(id, field, edge, "Dependency metadata has no target equivalent", rawLines.get(id), "metadata-only");
    }
  }
  return { records, unmapped };
}

export function run(args) {
  if (args.includes("--stage") || args.includes("--repository")) {
    if (args.length !== 7 || args[0] !== "--project" || !/^[A-Za-z0-9]+$/.test(args[1] ?? "") ||
        args[1].toLowerCase() === "global" || args[2] !== "--stage" || !args[3] ||
        args[4] !== "--repository" || !args[5] || !args[6]) {
      throw new Error("Usage: waystation-migrate --project <project-slug> --stage <absolute-new-dir> --repository <git-repo> <export.jsonl>");
    }
    const project = args[1].toLowerCase();
    const source = parseExport(readExport(args[6]));
    const report = preview(source, project);
    stageMigration({ project, stage: args[3], repository: args[5], sourceFile: args[6], report });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  const { project, file } = argumentsForPreview(args);
  const source = parseExport(readExport(file));
  process.stdout.write(`${JSON.stringify(preview(source, project), null, 2)}\n`);
}

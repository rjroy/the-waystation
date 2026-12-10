#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { runIssueOperation } from "../src/issue-store.mjs";

try {
  if (process.argv.length !== 3) throw new Error("Invalid usage: waystation-issue <operation>");
  const request = JSON.parse(readFileSync(0, "utf8"));
  console.log(JSON.stringify(runIssueOperation(process.argv[2], request)));
} catch (error) {
  console.error(`waystation-issue: ${error.message}`);
  process.exitCode = 1;
}

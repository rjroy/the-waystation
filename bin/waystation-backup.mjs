#!/usr/bin/env node
import { run } from "../src/backup.mjs";
import { requireLocalCommandConfig } from "../src/service-client.mjs";

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log("Usage: waystation-backup checkpoint | push --remote <remote> --branch <branch>");
  } else {
    requireLocalCommandConfig("Backup commands");
    run(args);
  }
} catch (error) {
  console.error(`waystation-backup: ${error.message}`);
  process.exitCode = 1;
}

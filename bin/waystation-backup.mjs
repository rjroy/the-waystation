#!/usr/bin/env node
import { run } from "../src/backup.mjs";
import { serviceMode } from "../src/service-client.mjs";

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log("Usage: waystation-backup checkpoint | push --remote <remote> --branch <branch>");
  } else {
    if (serviceMode()) {
      throw new Error("Backup commands require local authority and are unavailable in service mode");
    }
    run(args);
  }
} catch (error) {
  console.error(`waystation-backup: ${error.message}`);
  process.exitCode = 1;
}

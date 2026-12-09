#!/usr/bin/env node
import { run } from "../src/backup.mjs";

try {
  run(process.argv.slice(2));
} catch (error) {
  console.error(`projman-backup: ${error.message}`);
  process.exitCode = 1;
}

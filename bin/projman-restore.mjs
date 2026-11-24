#!/usr/bin/env node
import { run } from "../src/restore.mjs";

try {
  run(process.argv.slice(2));
} catch (error) {
  console.error(`projman-restore: ${error.message}`);
  process.exitCode = 1;
}

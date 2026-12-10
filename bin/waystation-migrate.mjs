#!/usr/bin/env node
import { run } from "../src/migration-preview.mjs";

try {
  run(process.argv.slice(2));
} catch (error) {
  console.error(`waystation-migrate: ${error.message}`);
  process.exitCode = 1;
}

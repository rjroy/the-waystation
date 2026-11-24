#!/usr/bin/env node
import { run } from "../src/store-init.mjs";

try {
  run(process.argv.slice(2));
} catch (error) {
  console.error(`projman: ${error.message}`);
  process.exitCode = 1;
}

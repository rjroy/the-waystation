#!/usr/bin/env node
import { run } from "../src/store-init.mjs";
import { serviceMode } from "../src/service-client.mjs";

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && ["help", "--help", "-h"].includes(args[0])) {
    console.log("Usage: waystation init | waystation register <slug> <repository> | waystation setup");
  } else {
    if (serviceMode()) {
      throw new Error("Service mode does not allow administrative commands; run them on the authority in local mode");
    }
    run(args);
  }
} catch (error) {
  console.error(`waystation: ${error.message}`);
  process.exitCode = 1;
}

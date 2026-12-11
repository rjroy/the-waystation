#!/usr/bin/env node
import { run } from "../src/store-init.mjs";
import { serviceLookupSelection, serviceMode } from "../src/service-client.mjs";
import { runCreation } from "../src/creation-checkouts.mjs";
import { runObservation } from "../src/observation-cli.mjs";

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && ["help", "--help", "-h"].includes(args[0])) {
    console.log("Usage: waystation init | waystation register <slug> <repository> | waystation refresh-repository <slug> | waystation setup | waystation selection --core <native-id> --terminal <native-id>");
  } else if (args[0] === "selection") {
    if (!serviceMode()) throw new Error("Selection requires service mode");
    if (args.length !== 5) throw new Error("Usage: waystation selection --core <native-id> --terminal <native-id>");
    const flags = new Map();
    for (let i = 1; i < args.length; i += 2) {
      const flag = args[i];
      if (!["--core", "--terminal"].includes(flag) || flags.has(flag) ||
          !args[i + 1] || args[i + 1].startsWith("-") ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(args[i + 1])) {
        throw new Error("Usage: waystation selection --core <native-id> --terminal <native-id>");
      }
      flags.set(flag, args[i + 1]);
    }
    if (!flags.has("--core") || !flags.has("--terminal")) {
      throw new Error("Usage: waystation selection --core <native-id> --terminal <native-id>");
    }
    const selection = await serviceLookupSelection({ coreId: flags.get("--core"), terminalId: flags.get("--terminal") });
    console.log(JSON.stringify({ selection }));
  } else if (args[0] === "observation") {
    console.log(JSON.stringify(await runObservation(args.slice(1))));
  } else {
    if (serviceMode()) {
      throw new Error("Service mode does not allow administrative commands; run them on the authority in local mode");
    }
    if (args[0] === "creation") console.log(JSON.stringify(runCreation(args.slice(1))));
    else run(args);
  }
} catch (error) {
  console.error(`waystation: ${error.message}`);
  process.exitCode = 1;
}

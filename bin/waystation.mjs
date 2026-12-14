#!/usr/bin/env node
import { adminUsage, run } from "../src/store-init.mjs";
import { requireLocalCommandConfig, requireServiceConfig, serviceLookupSelection, serviceWick } from "../src/service-client.mjs";
import { creationUsage, runCreation } from "../src/creation-client.mjs";
import { runObservation } from "../src/observation-cli.mjs";
import { issueListUsage, runIssueCommand } from "../src/issue-cli.mjs";
import { doctorUsage, runDoctor } from "../src/doctor.mjs";

const wickUsage = "Usage: waystation service wick latest|issue " +
  "(--project <slug> | --repository <identity>) [--id <id>] [--expected-project <slug>]";

async function runWick([operation, ...args]) {
  const names = new Map([
    ["--project", "project"], ["--repository", "repository"], ["--expected-project", "expectedProject"],
    ["--id", "id"],
  ]);
  const options = {};
  if (!["latest", "issue"].includes(operation)) throw new Error(wickUsage);
  for (let i = 0; i < args.length; i += 2) {
    const key = names.get(args[i]);
    if (!key || Object.hasOwn(options, key) || !args[i + 1] || args[i + 1].startsWith("--")) {
      throw new Error(wickUsage);
    }
    options[key] = args[i + 1];
  }
  requireServiceConfig();
  return serviceWick(operation, options);
}

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && ["help", "--help", "-h"].includes(args[0])) {
    console.log(adminUsage);
    console.log(doctorUsage);
    console.log("Usage: waystation selection --core <native-id> --terminal <native-id>");
    console.log(wickUsage);
    console.log(issueListUsage);
    console.log(creationUsage);
  } else if (args[0] === "doctor") {
    requireLocalCommandConfig("Doctor diagnostics");
    process.exitCode = runDoctor(args.slice(1));
  } else if (args[0] === "selection") {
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
    requireServiceConfig();
    const selection = await serviceLookupSelection({ coreId: flags.get("--core"), terminalId: flags.get("--terminal") });
    console.log(JSON.stringify({ selection }));
  } else if (args[0] === "observation") {
    console.log(JSON.stringify(await runObservation(args.slice(1))));
  } else if (args[0] === "issue") {
    console.log(await runIssueCommand(args.slice(1)));
  } else if (args[0] === "creation") {
    console.log(JSON.stringify(await runCreation(args.slice(1))));
  } else if (args[0] === "service" && args[1] === "wick") {
    console.log(JSON.stringify(await runWick(args.slice(2))));
  } else {
    requireLocalCommandConfig("Administrative commands");
    run(args);
  }
} catch (error) {
  console.error(`waystation: ${error.message}`);
  process.exitCode = 1;
}

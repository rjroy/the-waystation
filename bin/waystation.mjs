#!/usr/bin/env node
import { readOperation, readOptions, UsageError } from "../src/cli-args.mjs";
import { cliHelp } from "../src/cli-help.mjs";
import { isCanonicalGitHubRepository } from "../src/github-repository.mjs";
import { parseAdminCommand, runAdmin } from "../src/store-init.mjs";
import {
  identifier, issueId, projectSlug, requireLocalCommandConfig, serviceLookupSelection, serviceWick,
} from "../src/service-client.mjs";
import { runCreation } from "../src/creation-cli.mjs";
import { runObservation } from "../src/observation-cli.mjs";
import { runIssueCommand } from "../src/issue-cli.mjs";
import { runDoctor } from "../src/doctor.mjs";

function helpArguments(args) {
  const aliases = ["help", "--help", "-h"];
  if (!args.length || aliases.includes(args[0])) return args.slice(1);
  if (args[0] === "issue" && aliases.includes(args[1])) return args.slice(2);
  if (args[0] === "issue" && args[1] === "list" && aliases.includes(args[2])) return args.slice(3);
}

function runService(args) {
  const [, wickArgs] = readOperation(args, "service", ["wick"]);
  const [operation, flags] = readOperation(wickArgs, "service wick", ["latest", "issue"]);
  const slug = [projectSlug, "a lowercase project slug other than global"];
  const detail = operation === "issue";
  const options = readOptions(flags, {
    "--project": slug,
    "--repository": [isCanonicalGitHubRepository, "a lowercase github.com/<owner>/<repo> identity without .git"],
    ...(detail ? { "--id": [issueId, "an issue ID such as alpha-001"], "--expected-project": slug } : {}),
  }, detail ? ["--id"] : []);
  const project = options.get("--project");
  const repository = options.get("--repository");
  const expectedProject = options.get("--expected-project");
  if (project !== undefined && repository !== undefined) {
    throw new UsageError("--project and --repository are mutually exclusive");
  }
  if (detail && repository !== undefined && expectedProject === undefined) {
    throw new UsageError("Missing required option --expected-project for issue with --repository");
  }
  if (expectedProject !== undefined && repository === undefined) {
    throw new UsageError("--expected-project requires --repository for Wick issue");
  }
  return serviceWick(operation, { project, repository, expectedProject, id: options.get("--id") });
}

async function runSelection(args) {
  const nativeId = [(value) => !value.startsWith("-") && identifier(value),
    "a native ID of 1 to 128 ASCII letters, digits, underscores or hyphens, not starting with a hyphen"];
  const options = readOptions(args, { "--core": nativeId, "--terminal": nativeId }, ["--core", "--terminal"]);
  const selection = await serviceLookupSelection({ coreId: options.get("--core"), terminalId: options.get("--terminal") });
  console.log(JSON.stringify({ selection }));
}

try {
  const args = process.argv.slice(2);
  const help = helpArguments(args);
  if (help !== undefined) {
    readOptions(help, {});
    console.log(cliHelp);
  } else {
    const [command, ...rest] = args;
    switch (command) {
      case "doctor":
        readOptions(rest, {});
        requireLocalCommandConfig("Doctor diagnostics");
        process.exitCode = runDoctor();
        break;
      case "selection":
        await runSelection(rest);
        break;
      case "observation":
        console.log(JSON.stringify(await runObservation(rest)));
        break;
      case "issue":
        console.log(await runIssueCommand(rest));
        break;
      case "creation":
        console.log(JSON.stringify(await runCreation(rest)));
        break;
      case "service":
        console.log(JSON.stringify(await runService(rest)));
        break;
      default: {
        const admin = parseAdminCommand(command, rest);
        requireLocalCommandConfig("Administrative commands");
        runAdmin(admin);
      }
    }
  }
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`waystation: Usage error: ${error.message}\n\n${cliHelp}`);
  } else {
    console.error(`waystation: ${error.message}`);
  }
  process.exitCode = 1;
}

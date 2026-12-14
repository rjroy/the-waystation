#!/usr/bin/env node
import { migrateDashboard, MigrationError } from "../src/dashboard-migration.mjs";
import { requireLocalCommandConfig } from "../src/service-client.mjs";

const usage = "Usage: node scripts/waystation-dashboard-migrate.mjs --checkout <absolute-path> [--apply --approve <approval-token>]";
try {
  const args = process.argv.slice(2);
  const [checkoutFlag, checkout, applyFlag, approveFlag, token] = args;
  if (checkoutFlag !== "--checkout" ||
      !(args.length === 2 || (args.length === 5 && applyFlag === "--apply" &&
        approveFlag === "--approve" && /^[a-f0-9]{64}$/.test(token)))) {
    throw new MigrationError(usage);
  }
  try {
    requireLocalCommandConfig("Dashboard migration commands");
  } catch (error) {
    throw new MigrationError(error.message);
  }
  console.log(JSON.stringify(migrateDashboard(checkout, token), null, 2));
} catch (error) {
  // Arbitrary filesystem, JSON parser and Git errors can contain captured
  // text or credentials. Print only messages constructed by the operator tool.
  console.error(error instanceof MigrationError ? error.message :
    "Dashboard migration could not complete. Check private store permissions and metadata, then review a new plan.");
  process.exitCode = 1;
}

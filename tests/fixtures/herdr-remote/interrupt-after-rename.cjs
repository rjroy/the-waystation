const fs = require("node:fs");

const fixture = JSON.parse(fs.readFileSync(process.env.WS_HERDR_REMOTE_FIXTURE, "utf8"));
const rename = fs.renameSync;

fs.renameSync = (source, destination) => {
  rename(source, destination);
  if (destination !== fixture.manifest) return;
  // Model a persistence failure reported after the destination rename but
  // before the worker can record progress. Rehearsal uses a different path.
  fs.writeFileSync(fixture.mode, "publication-interrupted");
  fs.appendFileSync(fixture.journal, `${JSON.stringify({ event: "interrupted-after-rename", destination })}\n`);
  throw Object.assign(new Error("fixture: durability interrupted after rename"), { code: "EIO" });
};

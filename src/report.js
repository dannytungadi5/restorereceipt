import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { resolveWithin } from "./path-safety.js";

function sourceMatchesManifest(entry, dataDir, baseDir) {
  try {
    const safeDataDir = resolveWithin(baseDir, dataDir, "report fixture directory");
    const sourcePath = resolveWithin(safeDataDir, entry.file, "report source chunk");
    const plain = gunzipSync(readFileSync(sourcePath));
    return createHash("sha256").update(plain).digest("hex") === entry.sha256;
  } catch {
    return false;
  }
}

/** Render a human-readable report from the run receipt and its source manifest. */
export function renderMorningReport(receipt, manifest, dataDir, baseDir) {
  const usable = receipt.decision === "SAFE TO RELEASE";
  const restoreTime = receipt.rtoSeconds < 1 ? "<1 s" : `${receipt.rtoSeconds} seconds`;
  const lines = [
    `# Morning report: ${receipt.runId}`,
    "",
    `Decision: **${receipt.decision}**. Restore is ${usable ? "usable" : "not usable"}.`,
    `Restore time: ${restoreTime}. Fixture-only measurement, not an estimate for a real dataset.`,
    "",
    "Failed chunks:",
  ];

  if (receipt.failed.length === 0) {
    lines.push("- None.");
  } else {
    for (const failed of receipt.failed) {
      const entry = manifest.entries.find((item) => Number(item.id) === Number(failed.chunk));
      const sourceMatches = entry ? sourceMatchesManifest(entry, dataDir, baseDir) : false;
      const sourceStatus = sourceMatches ? "Source copy matches manifest digest." : "Source copy does not match manifest digest.";
      const action = sourceMatches ? "restore again from the source copy" : "replace the source copy";
      const table = String(failed.table).replaceAll("|", "\\|").replace(/[\r\n]/g, " ");
      const status = String(failed.status).replaceAll("|", "\\|").replace(/[\r\n]/g, " ");
      const detail = failed.error ? ` Evidence: ${String(failed.error).replaceAll("|", "\\|").replace(/[\r\n]/g, " ")}.` : "";
      lines.push(`- Chunk ${failed.chunk} (${table}), ${status}.${detail} ${sourceStatus} Action: ${action}.`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** Write the report beside the JSON receipt for this run. */
export function writeMorningReport(runDir, receipt, manifest, dataDir, baseDir) {
  const safeRunDir = resolveWithin(baseDir, runDir, "report output directory");
  const reportPath = resolveWithin(safeRunDir, "report.md", "morning report");
  if (!existsSync(safeRunDir)) throw new Error(`run directory does not exist: ${safeRunDir}`);
  writeFileSync(reportPath, renderMorningReport(receipt, manifest, dataDir, baseDir));
  return reportPath;
}

import { createHash } from "node:crypto";

const DEFAULT_PROJECT = "dannytungadi5_restorereceipt";
const BASE = "https://sonarcloud.io/api";

/**
 * Read the live quality gate and open issues from the public project API.
 * Natural-language issue text is deliberately excluded from the returned payload.
 * @param {{project?: string, branch?: string}} [options]
 */
export async function readSonarSnapshot({ project = process.env.SONAR_PROJECT_KEY ?? DEFAULT_PROJECT, branch = "main" } = {}) {
  if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(project) || !/^[A-Za-z0-9_.\/-]{1,100}$/.test(branch)) {
    throw new Error("invalid Sonar project or branch identifier");
  }
  const gateUrl = new URL(`${BASE}/qualitygates/project_status`);
  gateUrl.searchParams.set("projectKey", project);
  gateUrl.searchParams.set("branch", branch);
  const issuesUrl = new URL(`${BASE}/issues/search`);
  issuesUrl.searchParams.set("componentKeys", project);
  issuesUrl.searchParams.set("branch", branch);
  issuesUrl.searchParams.set("statuses", "OPEN");
  issuesUrl.searchParams.set("ps", "100");
  issuesUrl.searchParams.set("p", "1");

  const [gateResponse, issuesResponse] = await Promise.all([
    fetchJson(gateUrl),
    fetchJson(issuesUrl),
  ]);
  const gate = gateResponse.projectStatus?.status;
  if (!["OK", "ERROR", "NONE"].includes(gate)) throw new Error("Sonar quality-gate response was not verifiable");
  const issues = issuesResponse.issues;
  const total = Number(issuesResponse.total);
  if (!Array.isArray(issues) || !Number.isSafeInteger(total) || total < issues.length || total > 100) {
    throw new Error("Sonar issue response was not verifiable or exceeded the bounded result size");
  }

  const findings = issues.map((issue) => ({
    rule: boundedText(issue.rule, 120),
    severity: boundedText(issue.severity, 32),
    file: boundedText(String(issue.component ?? "").split(":").slice(1).join(":"), 240),
    line: Number.isSafeInteger(issue.line) ? issue.line : null,
    status: boundedText(issue.status, 24),
  }));
  const conditions = Array.isArray(gateResponse.projectStatus.conditions)
    ? gateResponse.projectStatus.conditions.map((condition) => ({
        metric: boundedText(condition.metricKey, 80),
        status: boundedText(condition.status, 16),
        actual: boundedText(condition.actualValue, 32),
        threshold: boundedText(condition.errorThreshold, 32),
      }))
    : [];
  const snapshot = {
    source: "SonarCloud public API",
    project,
    branch,
    checkedAt: new Date().toISOString(),
    analysisAt: boundedText(gateResponse.projectStatus.periods?.[0]?.date ?? "", 40),
    gate: gate === "OK" ? "PASSED" : gate,
    issuesTotal: total,
    findings,
    conditions,
  };
  snapshot.evidenceHash = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
  return snapshot;
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, { headers: { accept: "application/json" }, signal: controller.signal });
    if (!response.ok) throw new Error(`Sonar API returned HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function boundedText(value, max) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

export function unavailableSonarSnapshot() {
  return {
    source: "SonarCloud public API",
    project: process.env.SONAR_PROJECT_KEY ?? DEFAULT_PROJECT,
    branch: "main",
    checkedAt: new Date().toISOString(),
    analysisAt: "",
    gate: "UNKNOWN",
    issuesTotal: null,
    findings: [],
    conditions: [],
    evidenceHash: "",
  };
}

import { createHash } from "node:crypto";

export const SONAR_PROJECT_KEY = "dannytungadi5_restorereceipt";
const BASE = "https://sonarcloud.io/api";
const COMMIT_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const ANALYSIS_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * Read the quality gate for the latest Sonar analysis of the current project branch,
 * and require that analysis to match the exact checked-out commit.
 * @param {{branch: string, commitSha: string}} options
 */
export async function readSonarSnapshot({ branch, commitSha } = {}) {
  if (process.env.SONAR_PROJECT_KEY && process.env.SONAR_PROJECT_KEY !== SONAR_PROJECT_KEY) {
    throw new Error("Sonar project override does not match the pinned project");
  }
  if (!/^[A-Za-z0-9_.\/-]{1,100}$/.test(branch ?? "")) {
    throw new Error("current branch is missing or invalid for Sonar analysis");
  }
  if (!COMMIT_RE.test(commitSha ?? "")) {
    throw new Error("current commit is missing or invalid for Sonar analysis");
  }

  const analysesUrl = new URL(`${BASE}/project_analyses/search`);
  analysesUrl.searchParams.set("project", SONAR_PROJECT_KEY);
  analysesUrl.searchParams.set("branch", branch);
  analysesUrl.searchParams.set("ps", "1");
  const analysesResponse = await fetchJson(analysesUrl);
  const analysis = Array.isArray(analysesResponse.analyses) ? analysesResponse.analyses[0] : null;
  const analysisId = boundedText(analysis?.key, 100);
  const revision = boundedText(analysis?.revision, 64).toLowerCase();
  if (!analysis || !ANALYSIS_ID_RE.test(analysisId) || !COMMIT_RE.test(revision)) {
    throw new Error("Sonar analysis identity or revision was not verifiable");
  }
  if (revision !== commitSha.toLowerCase()) {
    throw new Error("Sonar analysis revision does not match the current commit");
  }

  // Query the gate for this exact analysis, not for whichever project/branch analysis is current
  // by the time a second request reaches SonarCloud.
  const gateUrl = new URL(`${BASE}/qualitygates/project_status`);
  gateUrl.searchParams.set("analysisId", analysisId);
  const issuesUrl = new URL(`${BASE}/issues/search`);
  issuesUrl.searchParams.set("componentKeys", SONAR_PROJECT_KEY);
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
    project: SONAR_PROJECT_KEY,
    branch,
    analysisId,
    revision,
    checkedAt: new Date().toISOString(),
    analysisAt: boundedText(analysis.date, 40),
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

export function unavailableSonarSnapshot({ branch = "unknown" } = {}) {
  return {
    source: "SonarCloud public API",
    project: SONAR_PROJECT_KEY,
    branch,
    analysisId: "",
    revision: "",
    checkedAt: new Date().toISOString(),
    analysisAt: "",
    gate: "UNKNOWN",
    issuesTotal: null,
    findings: [],
    conditions: [],
    evidenceHash: "",
  };
}

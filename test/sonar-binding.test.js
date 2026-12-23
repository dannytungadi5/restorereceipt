import assert from "node:assert/strict";
import { test } from "node:test";
import { readSonarSnapshot, SONAR_PROJECT_KEY } from "../src/sonar.js";

const commitSha = "a".repeat(40);
const branch = "fix/receipt-binding";

async function withFetch(fetchImpl, fn) {
  const previousFetch = globalThis.fetch;
  const previousProject = process.env.SONAR_PROJECT_KEY;
  delete process.env.SONAR_PROJECT_KEY;
  globalThis.fetch = fetchImpl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = previousFetch;
    if (previousProject === undefined) delete process.env.SONAR_PROJECT_KEY;
    else process.env.SONAR_PROJECT_KEY = previousProject;
  }
}

test("Sonar snapshot pins project, branch, analysis ID, and revision to the current commit", async () => {
  const requests = [];
  const snapshot = await withFetch(async (input) => {
    const url = new URL(input);
    requests.push(url);
    let payload;
    if (url.pathname.endsWith("/project_analyses/search")) {
      payload = { analyses: [{ key: "analysis-1", revision: commitSha, date: "2026-12-23T00:00:00Z" }] };
    } else if (url.pathname.endsWith("/qualitygates/project_status")) {
      payload = { projectStatus: { status: "OK", conditions: [] } };
    } else if (url.pathname.endsWith("/issues/search")) {
      payload = { issues: [], total: 0 };
    } else {
      throw new Error(`unexpected URL path ${url.pathname}`);
    }
    return new Response(JSON.stringify(payload), { status: 200 });
  }, () => readSonarSnapshot({ branch, commitSha }));

  assert.equal(snapshot.project, SONAR_PROJECT_KEY);
  assert.equal(snapshot.branch, branch);
  assert.equal(snapshot.analysisId, "analysis-1");
  assert.equal(snapshot.revision, commitSha);
  assert.equal(snapshot.gate, "PASSED");
  assert.equal(requests.length, 3);
  assert.equal(requests[0].searchParams.get("project"), SONAR_PROJECT_KEY);
  assert.equal(requests[0].searchParams.get("branch"), branch);
  assert.equal(requests[1].searchParams.get("analysisId"), "analysis-1");
  assert.equal(requests[2].searchParams.get("componentKeys"), SONAR_PROJECT_KEY);
  assert.equal(requests[2].searchParams.get("branch"), branch);
});

test("Sonar refuses a latest analysis from a different commit before reading its gate", async () => {
  const requests = [];
  await assert.rejects(withFetch(async (input) => {
    const url = new URL(input);
    requests.push(url);
    return new Response(JSON.stringify({ analyses: [{ key: "stale-analysis", revision: "b".repeat(40), date: "2026-12-22T00:00:00Z" }] }), { status: 200 });
  }, () => readSonarSnapshot({ branch, commitSha })), /revision does not match/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].pathname.endsWith("/project_analyses/search"), true);
});

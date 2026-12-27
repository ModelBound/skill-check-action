#!/usr/bin/env node
/**
 * ModelBound skill-check-action runner.
 * check (default): modelbound check on the runner. No API key, so it also works on forks.
 * trust, optimize, full: POST /api/cli/skill-audit (paid platform, needs MODELBOUND_API_KEY)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";

const COMMENT_MARKER = "<!-- modelbound-skill-check -->";

const mode = (process.env.INPUT_MODE || "check").toLowerCase();
const publishReport = process.env.INPUT_PUBLISH_REPORT !== "false";
const apiUrl = (process.env.INPUT_API_URL || "https://modelbound.co").replace(/\/$/, "");
const minTrust = Number(process.env.INPUT_MIN_TRUST || "0");
const shouldComment = process.env.INPUT_COMMENT !== "false";
const scanAllOnMain = process.env.INPUT_SCAN_ALL_ON_MAIN === "true";
const mcpVersion = process.env.INPUT_MCP_VERSION || "0.4.6";
const apiKey = process.env.MODELBOUND_API_KEY;
const githubToken = process.env.GITHUB_TOKEN;
const repo = process.env.GITHUB_REPOSITORY;
const runId = process.env.GITHUB_RUN_ID;
const githubApi = process.env.GITHUB_API_URL || "https://api.github.com";
const serverUrl = process.env.GITHUB_SERVER_URL || "https://github.com";
const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));

const defaultGlobs = [
  ".modelbound/**/*.md",
  ".cursor/rules/**/*.mdc",
  ".cursor/rules/**/*.md",
  ".claude/skills/**/SKILL.md",
  ".kiro/skills/**/*.md",
  ".github/skills/**/SKILL.md",
  ".agents/skills/**/SKILL.md",
  "**/SKILL.md",
  "**/CLAUDE.md",
  "**/AGENTS.md",
  ".cursorrules",
];
const globInput = process.env.INPUT_SKILLS_GLOB || defaultGlobs.join("\n");
const patterns = globInput.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);

function setOutput(name, value) {
  const out = process.env.GITHUB_OUTPUT;
  if (!out) return;
  fs.appendFileSync(out, `${name}=${String(value ?? "")}\n`);
}

function globMatch(relPath, pattern) {
  const re = pattern
    .replace(/\./g, "\\.")
    .replace(/\*\*\//g, "___DIRS___")
    .replace(/\*\*/g, "___ANY___")
    .replace(/\*/g, "[^/]*")
    .replace(/___DIRS___/g, "(?:.*/)?")
    .replace(/___ANY___/g, ".*");
  return new RegExp(`^${re}$`).test(relPath);
}

function matchesAnyGlob(relPath) {
  return patterns.some((p) => globMatch(relPath, p));
}

function isSkillPath(relPath) {
  return /(\.(md|mdc)|\.cursorrules)$/i.test(relPath) && matchesAnyGlob(relPath);
}

function listAllSkillFiles() {
  return execSync("git ls-files", { encoding: "utf8" })
    .split("\n")
    .map((s) => s.trim())
    .filter((f) => f && fs.existsSync(f) && isSkillPath(f));
}

function getChangedFiles() {
  const eventName = process.env.GITHUB_EVENT_NAME;
  try {
    if (eventName === "pull_request") {
      const base = event.pull_request.base.sha;
      const head = event.pull_request.head.sha;
      return execSync(`git diff --name-only ${base}...${head}`, { encoding: "utf8" })
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (eventName === "push" && event.before && event.before !== "0".repeat(40)) {
      return execSync(`git diff --name-only ${event.before} ${event.after}`, { encoding: "utf8" })
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  } catch {
    /* fall through */
  }
  return listAllSkillFiles();
}

function resolveSkillFiles() {
  const changed = getChangedFiles();
  const changedSkills = changed.filter((f) => fs.existsSync(f) && isSkillPath(f));
  if (changedSkills.length) return changedSkills;

  const onMainPush =
    process.env.GITHUB_EVENT_NAME === "push" &&
    (process.env.GITHUB_REF === "refs/heads/main" || event.ref === "refs/heads/main");
  if (scanAllOnMain && onMainPush) {
    const all = listAllSkillFiles();
    if (all.length) {
      console.log(
        `ModelBound skill check: no changed skill files — scanning all ${all.length} tracked file(s) on main (scan-all-on-main).`,
      );
      return all;
    }
  }
  return [];
}

function parseSkill(relPath) {
  const raw = fs.readFileSync(relPath, "utf8");
  let name = path.basename(relPath, path.extname(relPath));
  let description = "";
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fm) {
    for (const line of fm[1].split("\n")) {
      const m = line.match(/^([A-Za-z0-9_-]+):\s*(.+)$/);
      if (!m) continue;
      const val = m[2].trim().replace(/^["']|["']$/g, "");
      if (m[1] === "name") name = val;
      if (m[1] === "description") description = val;
    }
  }
  return { path: relPath, name, description, body_md: raw };
}

const windows = process.platform === "win32";
/** npx is a .cmd file on Windows and only runs through a shell there, so arguments are quoted. */
function npx(args, options) {
  return spawnSync("npx", windows ? args.map((a) => `"${a}"`) : args, { encoding: "utf8", shell: windows, maxBuffer: 64 * 1024 * 1024, ...options });
}

/** The free check. Runs from an empty folder so a project's npm settings can't change what runs. */
function runCheck(files) {
  const version = process.env.INPUT_CLI_VERSION || "latest";
  const found = [];
  for (let i = 0; i < files.length; i += 50) {
    const r = npx(["-y", `modelbound@${version}`, "--json", "check", ...files.slice(i, i + 50).map((f) => path.resolve(f))], { cwd: os.tmpdir() });
    const line = (r.stdout || "").split("\n").find((l) => l.startsWith("{"));
    if (!line) throw new Error(`The check didn't run: ${(r.stderr || r.error?.message || "no output").trim()}`);
    found.push(...JSON.parse(line).files.map((f, n) => ({ ...f, file: files[i + n] })));
  }
  return found;
}

async function checkMode(files, githubRunUrl) {
  const results = runCheck(files);
  const blocking = results.reduce((n, r) => n + r.blocking, 0);
  const warnings = results.reduce((n, r) => n + r.warnings, 0);
  const failed = blocking > 0 || (process.env.INPUT_STRICT === "true" && warnings > 0);
  const lines = ["### Skill check", "", failed ? `**${blocking} to fix, ${warnings} warnings** in ${results.length} file(s)` : `**No unsafe instructions** in ${results.length} file(s), ${warnings} warnings`, ""];
  for (const r of results) {
    if (!r.findings.length) continue;
    lines.push(`**\`${r.file}\`**`);
    for (const f of r.findings) {
      lines.push(`- ${f.severity === "blocking" ? "**Unsafe**" : "Warning"}${f.line ? `, line ${f.line}` : ""}: ${f.title}. ${f.fix}`);
      // Shown on the line in the pull request.
      const text = `${f.title}. ${f.fix}`.replace(/%/g, "%25").replace(/\r?\n/g, "%0A");
      console.log(`::${f.severity === "blocking" ? "error" : "warning"} file=${r.file},line=${f.line ?? 1}::${text}`);
    }
    lines.push("");
  }
  lines.push(`Run it yourself: \`npx modelbound check\``);
  const markdown = lines.join("\n");
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  setOutput("skills-scanned", String(results.length));
  setOutput("lint-status", blocking ? "fail" : warnings ? "warn" : "pass");
  setOutput("github-run-url", githubRunUrl);
  await upsertPrComment(markdown);
  console.log(`${results.length} file(s), ${blocking} unsafe, ${warnings} warnings`);
  if (failed) process.exitCode = 1;
}

function runLint(files) {
  const lines = [];
  let failed = false;
  const lintCwd = os.tmpdir();
  for (const file of files) {
    const absFile = path.resolve(file);
    const r = npx(["-y", `--package=modelbound-mcp@${mcpVersion}`, "modelbound-mcp", "lint", absFile], { cwd: lintCwd });
    const out = `${r.stdout || ""}${r.stderr || ""}`.trim();
    if (out) lines.push(out);
    if (r.status !== 0) failed = true;
  }
  return { failed, lines };
}

async function runAudit(files, lintLines) {
  const auditMode =
    mode === "optimize" ? "optimize-dry-run" : mode === "full" ? "full" : mode === "trust" ? "trust" : null;
  if (!auditMode) return null;
  if (!apiKey) {
    throw new Error(
      `mode=${mode} requires MODELBOUND_API_KEY. Add it as a repository secret, or use mode=check, which needs no account.`,
    );
  }
  const githubRunUrl = `${serverUrl}/${repo}/actions/runs/${runId}`;
  const res = await fetch(`${apiUrl}/api/cli/skill-audit`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      mode: auditMode,
      repo,
      workflow_run_id: String(runId),
      github_run_url: githubRunUrl,
      is_public: publishReport,
      scanned_files: files,
      lint_output: lintLines,
      skills: files.map(parseSkill),
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`skill-audit HTTP ${res.status}: ${JSON.stringify(body)}`);
  }
  return body;
}

function reportPageUrl() {
  return `${apiUrl}/connect/github-actions?repo=${encodeURIComponent(repo)}`;
}

function formatFindings(audit, lintLines, lintFailed) {
  const lines = [];
  const results = Array.isArray(audit?.results) ? audit.results : [];

  if (lintFailed && lintLines.length) {
    lines.push("#### MCP lint errors", "", "```text", ...lintLines, "```", "");
  }

  const withFindings = results.filter((r) => Array.isArray(r?.trust?.findings) && r.trust.findings.length);
  if (withFindings.length) {
    lines.push("#### Trust & safety findings", "");
    for (const r of withFindings) {
      lines.push(`**\`${r.path}\`** — ${r.trust.total}/100 (${r.tier ?? "—"})`);
      for (const f of r.trust.findings) {
        const icon = f.severity === "critical" ? "🔴" : f.severity === "warn" ? "🟡" : "ℹ️";
        lines.push(`- ${icon} **${f.severity}** · ${f.class}: ${f.message}`);
        if (f.hint) lines.push(`  - _Hint:_ ${f.hint}`);
      }
      lines.push("");
    }
  } else if (results.length) {
    lines.push("#### Trust & safety findings", "", "No findings — all scanned skills passed heuristics.", "");
  }

  return lines;
}

async function upsertPrComment(markdown) {
  if (!shouldComment || process.env.GITHUB_EVENT_NAME !== "pull_request" || !githubToken) return;
  const prNumber = event.pull_request.number;
  const [owner, name] = repo.split("/");
  const headers = {
    Authorization: `Bearer ${githubToken}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const listUrl = `${githubApi}/repos/${owner}/${name}/issues/${prNumber}/comments`;
  // Pull requests from forks get a read-only token, so the result stays in the job summary.
  const listRes = await fetch(listUrl, { headers }).catch(() => null);
  if (!listRes?.ok) return console.log("Couldn't read the pull request comments; see the job summary for the result.");
  const comments = await listRes.json();
  const existing = Array.isArray(comments)
    ? comments.find((c) => typeof c.body === "string" && c.body.includes(COMMENT_MARKER))
    : null;
  const body = `${COMMENT_MARKER}\n${markdown}`;
  let sent;
  if (existing?.id) {
    sent = await fetch(`${githubApi}/repos/${owner}/${name}/issues/comments/${existing.id}`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ body }),
    });
  } else {
    sent = await fetch(listUrl, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ body }),
    });
  }
  if (!sent.ok) console.log("Couldn't post a comment (it needs pull-requests: write); see the job summary for the result.");
}

async function main() {
  const skillFiles = resolveSkillFiles();
  const githubRunUrl = `${serverUrl}/${repo}/actions/runs/${runId}`;
  const pageUrl = reportPageUrl();

  if (!skillFiles.length) {
    console.log("ModelBound skill check: no skill files to scan — skipping.");
    console.log(`Badge may reflect the last published report. View report: ${pageUrl}`);
    console.log(`Latest workflow run: ${githubRunUrl}`);
    setOutput("skills-scanned", "0");
    setOutput("lint-status", "pass");
    setOutput("report-url", pageUrl);
    setOutput("github-run-url", githubRunUrl);
    return;
  }

  console.log(`ModelBound skill check: scanning ${skillFiles.length} file(s) in mode=${mode}`);
  skillFiles.forEach((f) => console.log(`  • ${f}`));

  if (mode === "check") return checkMode(skillFiles, githubRunUrl);

  let lintFailed = false;
  let lintLines = [];
  if (mode === "lint" || mode === "trust" || mode === "optimize" || mode === "full") {
    const lint = runLint(skillFiles);
    lintFailed = lint.failed;
    lintLines = lint.lines;
    if (lintLines.length) console.log(lintLines.join("\n\n"));
  }

  let audit = null;
  if (mode === "trust" || mode === "optimize" || mode === "full") {
    audit = await runAudit(skillFiles, lintLines);
    console.log(JSON.stringify(audit.summary ?? audit, null, 2));
  }

  const summary = audit?.summary;
  const avgTrust = summary?.avg_trust ?? null;
  const lintStatus = summary?.lint_status ?? (lintFailed ? "fail" : "pass");
  const badgeUrl = audit?.badge_url ?? `https://modelbound.co/api/badge/skills.svg?repo=${encodeURIComponent(repo)}`;
  const storedReportUrl = audit?.report_url ?? pageUrl;

  setOutput("skills-scanned", String(skillFiles.length));
  if (avgTrust != null) setOutput("avg-trust", String(avgTrust));
  setOutput("lint-status", lintStatus);
  setOutput("badge-url", badgeUrl);
  setOutput("report-url", storedReportUrl);
  setOutput("github-run-url", githubRunUrl);

  const mdLines = [
    "### ModelBound Skill Check",
    "",
    `**Mode:** \`${mode}\` · **Files:** ${skillFiles.length}`,
    "",
    ...skillFiles.map((f) => `- \`${f}\``),
    "",
  ];
  if (summary) {
    mdLines.push(
      `| Metric | Value |`,
      `| --- | --- |`,
      `| Trust | ${summary.avg_trust ?? "—"}/100 |`,
      `| Status | ${summary.lint_status ?? "—"} |`,
      `| Findings | ${summary.findings_count ?? 0} |`,
      `| Optimize savings (est.) | ${summary.optimize_savings_pct != null ? `${summary.optimize_savings_pct}%` : "—"} |`,
      "",
      `_Status reflects trust/safety heuristics (critical → fail, warn → warn). MCP lint output is listed separately when present._`,
      "",
      ...formatFindings(audit, lintLines, lintFailed),
      `[View full report](${storedReportUrl}) · [Workflow run](${githubRunUrl}) · [Badge](${badgeUrl})`,
    );
  } else if (lintFailed) {
    mdLines.push("#### MCP lint errors", "", "```text", ...lintLines, "```", "", `[Workflow run](${githubRunUrl})`);
  } else {
    mdLines.push("**Lint:** passed", "", `[Workflow run](${githubRunUrl})`);
  }
  await upsertPrComment(mdLines.join("\n"));

  if (lintFailed) {
    console.error("ModelBound skill check failed: lint errors found.");
    process.exit(1);
  }
  if (minTrust > 0 && avgTrust != null && avgTrust < minTrust) {
    console.error(`ModelBound skill check failed: avg trust ${avgTrust} < min-trust ${minTrust}`);
    process.exit(1);
  }
  if (lintStatus === "fail") {
    console.error("ModelBound skill check failed: critical trust findings.");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err?.message ?? err);
  process.exit(1);
});

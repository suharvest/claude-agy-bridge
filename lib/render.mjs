/**
 * Output rendering and markdown formatting for claude-agy-bridge.
 */

/**
 * Format markdown report for agent chat context or terminal consumption.
 */
export function formatMarkdownReport({
  job,
  prompt = '',
  resultText = '',
  rawStderr = '',
  exitCode = 0,
  modifiedFiles = [],
  usage = null,
  deniedActions = [],
  durationMs = null
}) {
  const isSuccess = exitCode === 0 && (job.status === 'SUCCESS' || !job.status || job.status === 'DONE');
  const statusBadge = isSuccess ? '✅ **Success**' : `❌ **Failed (Exit Code ${exitCode})**`;
  const durationSec = durationMs ? (durationMs / 1000).toFixed(2) + 's' : 'N/A';

  const sections = [];

  // 1. Execution Summary
  sections.push(`## 🛡️ Antigravity Bridge Execution Summary

- **Status**: ${statusBadge}
- **Job ID**: \`${job.id}\`
- **Conversation ID**: ${job.agy_conversation_id ? `\`${job.agy_conversation_id}\`` : '*Not assigned*'}
- **Model**: \`${job.model || 'default'}\`
- **Mode**: ${job.write ? '✏️ `workspace-write` (--dangerously-skip-permissions)' : '🔒 `read-only` (safe inspection)'}
- **Duration**: ${durationSec}`);

  if (usage) {
    const inTokens = usage.input_tokens || 0;
    const outTokens = usage.output_tokens || 0;
    const thinkingTokens = usage.thinking_tokens || 0;
    const cacheTokens = usage.cache_read_tokens || 0;

    let tokenDetails = `in: ${inTokens}, out: ${outTokens}`;
    if (thinkingTokens > 0) tokenDetails += `, thinking: ${thinkingTokens}`;
    if (cacheTokens > 0) tokenDetails += `, cache: ${cacheTokens}`;

    sections.push(`- **Token Usage**: ${tokenDetails}`);
  }

  // 2. Result
  sections.push(`### 📋 Antigravity Response

${resultText ? resultText.trim() : '*(No text output returned)*'}`);

  // 3. Denied Actions (if read-only blocked write actions)
  if (deniedActions && deniedActions.length > 0) {
    sections.push(`### 🔒 Protected Actions (Read-Only Mode)

The following actions were denied by Antigravity because \`--write\` was not specified:
${deniedActions.map(a => `- **${a.display_name || a.action}** (${a.action})`).join('\n')}

> Pass \`--write\` if you want Antigravity to apply these file modifications or execute shell commands.`);
  }

  // 4. Stderr if failed or warning
  if (exitCode !== 0 && rawStderr && rawStderr.trim()) {
    sections.push(`### ⚠️ Stderr / Diagnostic Output

\`\`\`
${rawStderr.trim().slice(0, 2000)}
\`\`\``);
  }

  // 5. Modified Files
  sections.push(`### 📝 Modified Files

${
  modifiedFiles && modifiedFiles.length > 0
    ? modifiedFiles.map(f => `- \`${f}\``).join('\n')
    : '*No workspace files were modified.*'
}`);

  // 6. Next Steps
  sections.push(`### 🚀 Next Steps

- **Resume conversation context**:
  \`\`\`bash
  agy-bridge task "<follow-up prompt>" --resume ${job.id} ${job.write ? '--write' : ''}
  \`\`\`
- **View raw job artifact**:
  \`\`\`bash
  agy-bridge result ${job.id}
  \`\`\``);

  return sections.join('\n\n');
}

/**
 * Format single job status view.
 */
export function formatJobStatus(job) {
  const durationSec = job.duration_ms ? (job.duration_ms / 1000).toFixed(2) + 's' : 'N/A';
  const modifiedCount = job.modified_files ? job.modified_files.length : 0;

  return `Job: ${job.id}
----------------------------------------
Status:          ${job.status} (exit ${job.exit_code ?? 'null'})
Conversation ID: ${job.agy_conversation_id || 'N/A'}
Parent Job:      ${job.parent_job_id || 'none'}
Model:           ${job.model || 'default'}
Effort:          ${job.effort || 'default'}
Write Mode:      ${job.write ? 'true' : 'false'}
Created:         ${job.created_at}
Duration:        ${durationSec}
Workspace:       ${job.workspace_root}
Modified Files:  ${modifiedCount} file(s)
Artifact:        ${job.artifact_file || 'none'}
Prompt:          ${job.prompt ? job.prompt.slice(0, 80).replace(/\n/g, ' ') : ''}
`;
}

/**
 * Format jobs list table.
 */
export function formatJobList(jobs) {
  if (!jobs || jobs.length === 0) {
    return 'No jobs found in history.';
  }

  const header = `JOB ID                 STATUS   CONVERSATION ID                        CREATED AT            FILES  PROMPT`;
  const separator = `-------------------------------------------------------------------------------------------------------------`;

  const rows = jobs.map(j => {
    const id = j.id.padEnd(22, ' ');
    const status = (j.status || 'UNKNOWN').slice(0, 8).padEnd(8, ' ');
    const convId = (j.agy_conversation_id || 'N/A').padEnd(38, ' ');
    const date = (j.created_at || '').slice(0, 19).replace('T', ' ').padEnd(21, ' ');
    const files = String(j.modified_files ? j.modified_files.length : 0).padStart(5, ' ');
    const prompt = (j.prompt || '').replace(/\s+/g, ' ').slice(0, 30);
    return `${id} ${status} ${convId} ${date} ${files}  ${prompt}`;
  });

  return [header, separator, ...rows].join('\n');
}

/**
 * Format setup and health check report.
 */
export function formatSetupReport({
  agyBin,
  agyVersion,
  stateDir,
  healthy,
  errors = []
}) {
  const lines = [];
  lines.push('==================================================');
  lines.push(' 🛡️  Antigravity Bridge (agy-bridge) Health Check');
  lines.push('==================================================');
  lines.push(`- agy CLI binary:   ${agyBin ? `✅ ${agyBin}` : '❌ Not found in PATH'}`);
  if (agyVersion) {
    lines.push(`- agy CLI version:  ✅ ${agyVersion}`);
  }
  lines.push(`- State Directory:  📁 ${stateDir}`);

  if (healthy) {
    lines.push('\nStatus: ✅ Operational. All prerequisites satisfied.');
  } else {
    lines.push('\nStatus: ❌ Issues detected:');
    for (const err of errors) {
      lines.push(`  - ${err}`);
    }
  }

  return lines.join('\n');
}

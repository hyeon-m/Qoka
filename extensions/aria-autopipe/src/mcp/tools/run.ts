/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ToolDefinition, textResult, errorResult } from './types';
import { services } from '../../common/services';
import { resolveRunTarget } from '../../runtime/builtinServer';
import { windowsToWsl, builtInLabel } from '../../common/dockerEnv';
import { workspaceFolderPath, copyRemoteDirToLocal, listLocalFiles, uniqueRunName, isMountedRepo } from '../../common/workspaceSync';
import { humanSize } from '../../common/workspaceSync';
import { workspacePathsFor } from '../../common/types';
import { openResultsInEditor, describeOpenedResults } from '../../common/openResults';
import {
	RunJob, jobBodyScript, jobLaunchScript, jobStatusScript, jobStopScript, jobCleanupScript, parseJobStatus,
	saveJob, loadJob, listJobs, humanDuration, JobStatus, JOB_STATE_FILES,
} from './runJobs';
import { FailureSignal, failureSignal, decideRecovery, activeBuiltInJobs, probeScript, PROBE_OK, healthyNote, blockedNote } from './wslRecovery';

/**
 * qoka-run MCP: run a short, self-contained script on the Qoka local run environment
 * (the SAME WSL distro / VM autopipe uses - shared via VMManager) for quick,
 * one-off tasks. Distinct from autopipe, which builds reproducible multi-step
 * pipelines.
 *
 * Results land in the project's `results/<run-name>/` folder (the script in `analysis/<run-name>/`), whichever
 * target ran them. On Windows the local run environment is WSL, so the run dir IS the
 * project's analysis dir seen through the /mnt mount - the code writes straight
 * to local disk, no copy. Everywhere else (Mac/Linux local VM, and ANY remote
 * SSH server) the run dir lives on the server and is SFTP-copied back into
 * results/<run-name>/ before this tool returns, so the AI never has to read the
 * files over SSH and re-write them locally by hand.
 */

type Lang = 'bash' | 'python' | 'node';

// How each language is executed on the local run environment. Python ALWAYS runs via
// `uv run` so third-party packages (scanpy, numpy, …) resolve automatically from
// the script's inline dependency metadata. `--no-project` keeps uv from adopting
// a pyproject.toml that happens to sit above the analysis dir - the run stays a
// self-contained script. (uv keeps its venv/cache in the user's ext4 home, so
// running from the /mnt-mounted analysis dir doesn't pay the drvfs I/O penalty.)
const LANGS: Record<Lang, { file: string; run: (f: string) => string }> = {
	bash: { file: 'main.sh', run: f => `bash '${f}'` },
	python: { file: 'main.py', run: f => `uv run --no-project '${f}'` },
	node: { file: 'main.js', run: f => `node '${f}'` },
};

// Ensure uv exists (self-healing fallback to the WSL provisioner's install):
// if missing, install it to the user's ~/.local/bin - no root needed. Runs only
// for python and short-circuits instantly when uv is already present.
const ENSURE_UV = 'command -v uv >/dev/null 2>&1 || curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR="$HOME/.local/bin" UV_NO_MODIFY_PATH=1 sh';

/**
 * Shell lines that define `qoka_run CMD...`: it runs CMD with a time limit of `seconds`. CMD runs with
 * QOKA_RUN_ID set to an id unique to this run, which uv, python and every other child inherit.
 * - When the host's `timeout` accepts -k (GNU coreutils), it is used: it signals CMD's whole process group
 *   (TERM, then KILL 10 s later).
 * - Otherwise (no `timeout`, or a BusyBox / old coreutils one that rejects -k) a watchdog shell sleeps in
 *   1 s steps and, when the limit is reached, finds every process that carries the run's id in /proc and
 *   stops it (TERM, then KILL 10 s later) - the whole tree, also inside the WSL bubblewrap sandbox, whose
 *   processes the host /proc still lists. Without /proc (a macOS SSH host) it stops CMD and its direct
 *   children with pkill -P. The watchdog ends within a second once CMD finishes.
 * Either way a run that hit the limit prints a "[qoka] stopped" line and exits 124. For a loop run it
 * also exports QOKA_LOOP_SCOPE so killLoopScope can find the loop's processes.
 */
export function runGuard(seconds: number, loopScope?: string): string {
	const s = Math.max(1, Math.round(seconds));
	const lines = [
		'QOKA_RID="qr$$-$(date +%s 2>/dev/null)-${RANDOM:-0}"',
		'if timeout -k 1 5 true >/dev/null 2>&1; then QOKA_GNU_TIMEOUT=1; else QOKA_GNU_TIMEOUT=0; fi',
		'qoka_kill_rid() {',
		'  if [ -d /proc/self ]; then',
		'    for d in /proc/[0-9]*; do',
		'      [ -O "$d/environ" ] || continue',
		'      if { tr "\\000" "\\n" < "$d/environ"; } 2>/dev/null | { while IFS= read -r l; do [ "$l" = "QOKA_RUN_ID=$QOKA_RID" ] && exit 0; done; exit 1; }; then kill -"$1" "${d#/proc/}" 2>/dev/null; fi',
		'    done',
		'  else',
		'    pkill -"$1" -P "$2" 2>/dev/null; kill -"$1" "$2" 2>/dev/null',
		'  fi',
		'}',
		'qoka_run() {',
		'  if [ "$QOKA_GNU_TIMEOUT" = 1 ]; then',
		`    timeout -k 10 ${s} env QOKA_RUN_ID="$QOKA_RID" "$@"; qoka_rc=$?`,
		`    if [ "$qoka_rc" -eq 124 ]; then echo "[qoka] stopped: the run reached its ${s} s time limit" >&2; fi`,
		'    return $qoka_rc',
		'  fi',
		'  env QOKA_RUN_ID="$QOKA_RID" "$@" &',
		'  qoka_pid=$!',
		'  (',
		'    i=0',
		`    while [ "$i" -lt ${s} ]; do sleep 1; i=$((i + 1)); kill -0 "$qoka_pid" 2>/dev/null || exit 0; done`,
		'    : > "${TMPDIR:-/tmp}/.qoka-timeout-$QOKA_RID"',
		'    qoka_kill_rid TERM "$qoka_pid"; sleep 10; qoka_kill_rid KILL "$qoka_pid"',
		'  ) >/dev/null 2>&1 &',
		'  wait "$qoka_pid"; qoka_rc=$?',
		'  if [ -e "${TMPDIR:-/tmp}/.qoka-timeout-$QOKA_RID" ]; then',
		`    rm -f "\${TMPDIR:-/tmp}/.qoka-timeout-$QOKA_RID"; echo "[qoka] stopped: the run reached its ${s} s time limit" >&2; qoka_rc=124`,
		'  fi',
		'  return $qoka_rc',
		'}',
	];
	if (loopScope && /^loops\/[A-Za-z0-9._/-]+$/.test(loopScope) && !loopScope.includes('..')) {
		lines.push(`export QOKA_LOOP_SCOPE='${loopScope}'`);
	}
	return lines.join('\n');
}

/**
 * Shell that kills every process in the run environment whose environment carries QOKA_LOOP_SCOPE equal to
 * `scope` or below it (scope/...), and prints how many it killed. Read from /proc, so it also finds runs
 * inside the WSL bubblewrap sandbox (own PID namespace, same host /proc), on an SSH server and in the VM.
 */
export function killScopeScript(scope: string): string {
	return [
		`s='${scope}'`,
		'pids=""',
		'for d in /proc/[0-9]*; do',
		'  [ -O "$d/environ" ] || continue',
		'  v=$({ tr "\\0" "\\n" < "$d/environ"; } 2>/dev/null | sed -n "s/^QOKA_LOOP_SCOPE=//p" | head -n1)',
		'  case "$v" in "$s"|"$s"/*) pids="$pids ${d#/proc/}";; esac',
		'done',
		'if [ -n "$pids" ]; then kill -TERM $pids 2>/dev/null; sleep 2; kill -KILL $pids 2>/dev/null; fi',
		'echo "killed:$(echo $pids | wc -w)"',
	].join('\n');
}

/**
 * Stop every run_code / evaluator process of one loop in the ACTIVE run environment (the loop engine calls
 * this when it cuts off or stops an iteration, and when the loop ends). Returns how many were killed.
 */
export async function killLoopScope(scope: string): Promise<number> {
	if (!/^loops\/[A-Za-z0-9._/-]+$/.test(scope) || scope.includes('..')) { return 0; }
	const { profile: ep } = await resolveRunTarget();
	const { ssh } = services();
	const r = await ssh.run(ep, killScopeScript(scope.replace(/\/+$/, '')), { timeoutMs: 30000 });
	const m = /killed:(\d+)/.exec(r.stdout ?? '');
	return m ? Number(m[1]) : 0;
}

/**
 * Prepend PEP 723 inline script metadata declaring `deps` so `uv run` installs
 * them. No-op when the code already carries its own `# /// script` block (the AI
 * may write one directly) or when there are no deps.
 */
function injectPep723(code: string, deps: string[]): string {
	if (!deps.length || /^\s*#\s*\/\/\/\s*script/m.test(code)) { return code; }
	const arr = deps.map(d => `"${d.replace(/["\\]/g, '')}"`).join(', ');
	return ['# /// script', `# dependencies = [${arr}]`, '# ///', '', code].join('\n');
}

// Markers delimiting the metadata the run script appends after the user's stdout,
// so one connection can report both the output and where it actually ran.
const META_MARK = '<<<QOKA-RUN-META>>>';
const FILES_MARK = '<<<QOKA-RUN-FILES>>>';

/** Largest single result file copied back WITHOUT asking. Anything bigger is
 *  reported so the assistant can ASK the user whether to download it, rather
 *  than pulling a multi-GB output onto their laptop unasked. */
const MAX_COPY_BYTES = 20 * 1024 * 1024;

/** Split the run script's trailing metadata block off the user's stdout. */
function splitMeta(raw: string): { stdout: string; runDir?: string; files: string[] } {
	const at = raw.lastIndexOf(META_MARK);
	if (at < 0) {
		return { stdout: raw, files: [] };
	}
	const stdout = raw.slice(0, at).replace(/\n$/, '');
	const rest = raw.slice(at + META_MARK.length).split('\n').map(l => l.trim()).filter(Boolean);
	const filesAt = rest.indexOf(FILES_MARK);
	const runDir = filesAt === 0 ? undefined : rest[0];
	const files = filesAt >= 0 ? rest.slice(filesAt + 1) : [];
	return { stdout, runDir, files };
}

/** Show a path the user can actually locate: under their home it becomes `~/…`,
 *  which is shorter and unambiguous across machines. Native separators kept. */
function homeRelative(p: string): string {
	const home = os.homedir();
	if (home && (p === home || p.startsWith(home + path.sep))) {
		return `~${p.slice(home.length)}`;
	}
	return p;
}

/** Subfolders (relative to the run dir) that actually hold results, so the answer
 *  can name them instead of leaving the user to hunt through the tree. */
function resultSubdirs(files: string[]): string[] {
	const dirs = new Set<string>();
	for (const rel of files) {
		const idx = rel.lastIndexOf('/');
		if (idx > 0) { dirs.add(rel.slice(0, idx)); }
	}
	return [...dirs].sort();
}

const STDOUT_CAP = 12000;
const STDERR_CAP = 4000;

function cap(s: string, n: number): string {
	return s.length <= n ? s : s.slice(0, n) + `\n…[truncated ${s.length - n} more chars - see the run folder]`;
}

// Fallback name, used only when the caller gave no usable label. A counter
// breaks ties when two calls land in the same second (new Date() only has
// second/ms granularity and can collide).
let seq = 0;
function timestampId(): string {
	seq = (seq + 1) % 100000;
	const ts = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '');
	return `${ts}-${String(seq).padStart(5, '0')}`;
}

/** Kebab-case slug of the caller's label. Deliberately restricted to [a-z0-9-]:
 *  the name becomes BOTH a Windows path segment and a directory inside a remote
 *  shell command, so anything else risks quoting or path trouble. */
function slugify(label: string): string {
	return label
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 48)
		.replace(/-+$/g, '');
}

/** Stable per-project key for the WSL bubblewrap sandbox home
 *  (`~/.qoka/sandboxes/<key>`). Derived from the OPEN workspace's absolute path so
 *  the SAME project always maps to the SAME sandbox (its installs/venvs persist and
 *  are reused), while two different folders - even same-named - get distinct keys
 *  via the path hash. Readable folder-name prefix + short hash for uniqueness. */
function projectSandboxKey(root: string): string {
	const base = slugify(path.basename(root)) || 'project';
	const hash = crypto.createHash('sha256').update(root).digest('hex').slice(0, 8);
	return `${base}-${hash}`;
}

/** A run on the built-in environment failed in a way that MIGHT mean the environment itself is
 *  broken (see wslRecovery.ts). Probe it first; reset it (`VMManager.recover`: stop + on Windows
 *  `wsl --shutdown` + start - keeps all data, never --unregister) only when it really does not
 *  answer and no background run would be killed by the reset. Returns whether it was reset, and
 *  a note for the AI when it was not. Every decision is logged as one [qoka-timing] line. */
async function checkBuiltInAfterFailure(
	ep: Awaited<ReturnType<typeof resolveRunTarget>>['profile'],
	signal: FailureSignal,
	probePaths: string[],
	wsRoot: string | undefined,
	timeoutS: number,
): Promise<{ reset: boolean; note?: string }> {
	let probeOk = false;
	for (let attempt = 0; attempt < 2 && !probeOk; attempt++) {
		try {
			const pr = await services().ssh.run(ep, probeScript(probePaths), { timeoutMs: 15_000 });
			probeOk = pr.exitCode === 0 && pr.stdout.includes(PROBE_OK);
		} catch { /* not answering */ }
	}
	const jobs = probeOk ? [] : activeBuiltInJobs(listJobs(wsRoot));
	const decision = decideRecovery(probeOk, jobs.length);
	console.log(`[qoka-timing] recover check: reason=${signal}, probe=${probeOk ? 'ok' : 'fail'}, jobs=${jobs.length} -> ${decision === 'reset' ? 'shutdown' : 'skip'}`);
	if (decision === 'healthy') { return { reset: false, note: healthyNote(signal, timeoutS) }; }
	if (decision === 'blocked-by-jobs') { return { reset: false, note: blockedNote(jobs) }; }
	await services().vm.recover();
	return { reset: true };
}

/** Heuristic: does a FAILED run's stderr say a tool / command / package is simply
 *  NOT INSTALLED (as opposed to a real code bug)? Used to inject an install-and-retry
 *  directive into the result so the AI installs it and finishes the task itself,
 *  instead of relaying a bare "not installed" to the user. Kept to unambiguous
 *  "missing executable / missing module" phrasings so a normal error never trips it. */
function looksLikeMissingTool(stderr: string): boolean {
	const s = (stderr || '').toLowerCase();
	return s.includes('command not found')
		|| s.includes(': not found')
		|| s.includes('not recognized as an internal or external command')
		|| s.includes('no module named')
		|| s.includes('modulenotfounderror')
		|| s.includes('is not installed')
		|| s.includes('executable not found')
		|| s.includes('no such command')
		|| s.includes('packagesnotfounderror');
}

/** Background run limits: default 24 h, at most 72 h. */
const BG_DEFAULT_S = 24 * 3600;
const BG_MAX_S = 72 * 3600;

/** Which connection a job ran on, so check_run/stop_run refuse to look on a different one. The built-in
 *  environment's SSH port can change between Qoka launches, so it is one key whatever the port. */
function endpointKey(ep: { username: string; host: string; port: number }, isBuiltIn: boolean): string {
	return isBuiltIn ? 'built-in' : `${ep.username}@${ep.host}:${ep.port}`;
}

/** Resolve the active run target for a job, or explain why it cannot be reached from here. */
async function jobTarget(job: RunJob): Promise<{ ep: Awaited<ReturnType<typeof resolveRunTarget>>['profile'] } | { error: string }> {
	const { profile: ep, isBuiltIn } = await resolveRunTarget();
	if (endpointKey(ep, isBuiltIn) !== job.endpointKey) {
		return { error: `Job ${job.id} runs on ${job.targetLabel}, but the active connection is now ${isBuiltIn ? builtInLabel() : `${ep.username}@${ep.host}:${ep.port}`}. Ask the user to switch the connection back in the Settings tab, then check again.` };
	}
	return { ep };
}

/**
 * A job has ended (or been stopped): bring its results into the project exactly as run_code does - nothing
 * to copy when mounted, an SFTP copy-back otherwise - remove the job's state files and the duplicate script,
 * and record the outcome so later checks answer without the server.
 */
async function finalizeJob(job: RunJob, ep: Parameters<typeof copyRemoteDirToLocal>[0], status: JobStatus, state: 'done' | 'lost' | 'stopped'): Promise<RunJob> {
	const { ssh } = services();
	let savedTo: string | undefined;
	let skipped: string[] = [];
	let copyNote: string | undefined;
	if (job.mounted && job.localDir) {
		savedTo = job.localDir;
	} else if (job.wsRoot) {
		const dest = path.join(job.wsRoot, job.resultsRel);
		try {
			const summary = await copyRemoteDirToLocal(ep, job.runDir, dest, { maxFileBytes: MAX_COPY_BYTES });
			savedTo = dest;
			skipped = summary.skipped.filter(f => !JOB_STATE_FILES.includes(path.basename(f)));
			if (summary.failed > 0) {
				copyNote = `${summary.failed} file(s) could not be copied back: ${summary.errors.slice(0, 3).join('; ')}. They are still on the server at ${job.runDir}.`;
			}
		} catch (e) {
			copyNote = `Automatic copy of the results into the project FAILED (${(e as Error).message}). The files are still on the server at ${job.runDir}. Tell the user, and offer to retry with download_results.`;
		}
	}
	try { await ssh.run(ep, jobCleanupScript(job.runDir), { timeoutMs: 20_000 }); } catch { /* best-effort */ }
	if (savedTo) {
		for (const f of [...JOB_STATE_FILES, job.file]) {
			try { fs.rmSync(path.join(savedTo, f), { force: true }); } catch { /* best-effort */ }
		}
	}
	job.final = { state, exitCode: status.exitCode, finishedAt: new Date().toISOString(), savedTo, skipped, copyNote };
	saveJob(job);
	return job;
}

/** The answer check_run / stop_run give for a job. */
async function describeJobResult(job: RunJob, status: JobStatus | undefined, openFiles: boolean): Promise<string> {
	const lines: string[] = [];
	const f = job.final;
	if (!f) {
		lines.push(`Job ${job.id} is STILL RUNNING on ${job.targetLabel}${status?.elapsedS !== undefined ? ` (running for ${humanDuration(status.elapsedS)}, limit ${humanDuration(job.limitS)})` : ''}.`);
		lines.push('', 'Latest output (stdout.log):', status?.stdoutTail ? cap(status.stdoutTail, STDOUT_CAP) : '(nothing yet)');
		if (status?.stderrTail) { lines.push('', 'Latest stderr.log:', cap(status.stderrTail, STDERR_CAP)); }
		lines.push('', 'Tell the user what it is doing now (from the lines above). Check again with check_run (wait_s up to 240); do not start the work a second time.');
		return lines.join('\n');
	}
	const how = f.state === 'stopped' ? 'was STOPPED' : f.state === 'lost'
		? 'ENDED WITHOUT AN EXIT CODE (the run environment restarted or Qoka was closed while it ran)'
		: `FINISHED (exit ${f.exitCode})`;
	lines.push(`Job ${job.id} on ${job.targetLabel} ${how}.`);
	if (status) {
		lines.push('', 'stdout.log (last lines):', status.stdoutTail ? cap(status.stdoutTail, STDOUT_CAP) : '(empty)');
		if (status.stderrTail) { lines.push('', 'stderr.log (last lines):', cap(status.stderrTail, STDERR_CAP)); }
	}
	if (f.savedTo) {
		const files = listLocalFiles(f.savedTo);
		lines.push('', `Results are saved on the user's own computer at: ${homeRelative(f.savedTo)} (${job.resultsRel}/ in the project; the script is in ${job.codeRel}/).`);
		if (openFiles) {
			lines.push(...describeOpenedResults(await openResultsInEditor(f.savedTo, files)));
		}
		if (f.skipped?.length) {
			lines.push(`These are too large to copy back automatically (over ${humanSize(MAX_COPY_BYTES)}) and are still on the server in ${job.runDir}: ${f.skipped.join(', ')}. Tell the user and ASK whether to download them (download_results with confirm_large: true once they agree).`);
		}
	} else if (!job.wsRoot) {
		lines.push('', `No project folder was open, so the results stay on the run target at ${job.runDir}.`);
	}
	if (f.copyNote) { lines.push('', f.copyNote); }
	if (f.state === 'lost') {
		lines.push('', 'Tell the user the run was interrupted, show what it got to (above), and offer to start it again.');
	}
	return lines.join('\n');
}

export const RUN_TOOLS: ToolDefinition[] = [
	{
		name: 'run_code',
		description:
			'Use this to RUN CODE for QUICK, one-off tasks - a version check, a short script, a single analysis (e.g. "run this scanpy analysis"). ALSO use this to CHECK whether a package/tool is installed (run a tiny import/version script here) - do NOT check your own machine with `python -c`/`pip show`/`which`, which inspects the WRONG environment. For LONG / multi-step / reproducible pipelines, use the qoka-autopipe MCP\'s execute_pipeline instead: run_code and execute_pipeline are the TWO correct ways to run code, chosen by quick-vs-pipeline - the terminal is never one of them. When the user just says "run this code" (실행/돌려) without specifying quick-vs-pipeline, ASK first, offering the THREE ways: "바로 실행(run_code), 재현 파이프라인(autopipe), 아니면 노트북으로 셀 단위 실행(create_notebook) 중 어떻게 할까요?" rather than assuming. This decision is PER-REQUEST: when the user asks to run a DIFFERENT or NEW analysis - even right after an autopipe run in the SAME session - do NOT carry over the previous mode; ASK again. Never assume a pipeline just because autopipe was used before. NEVER run code in your own terminal / bash / shell tool - that bypasses the Qoka run environment and is WRONG; if you already ran it in your terminal and it failed, STOP and use this instead. Before running ANY code, ALWAYS call get_workspace_info (qoka-environment MCP) first to confirm the ACTIVE connection - the local run environment OR the SSH server selected in the Settings tab (the SAME target autopipe uses) - and tell the user where it will run. Runs on that connection and returns stdout/stderr; the result states which target it actually ran on. ALWAYS pass `label` - a short kebab-case summary of what the USER asked for - so the result folder is named after the work: results/rna-velocity-umap/ for outputs, analysis/rna-velocity-umap/ for the script instead of an unreadable timestamp. Do NOT put a date, time or counter in it; a repeat name gets -2, -3 automatically. '
			+ 'Python runs via uv, so you can request any packages (scanpy, numpy, pandas, …) in `dependencies` and they are installed automatically before the code runs - no setup needed. '
			+ 'For NON-Python tools (conda/bioconda CLIs like samtools/bwa/R), use a bash script with micromamba (install it in-script if missing). ALWAYS uv for Python, micromamba for everything else - never pip. When an installed Qoka skill matches the task (scanpy, scvi-tools, biopython, gget, anndata, …), use that skill for the analysis. '
			+ 'INSTALL-IF-MISSING - THIS IS MANDATORY, applies to EVERY availability/version check: if ANYTHING is not installed, you MUST install it yourself in the SAME run and continue - you are NEVER allowed to stop and hand the user a "not installed" / "command not found" answer. The run environment has network and is disposable, so install whatever is missing (Python packages via `dependencies`/uv; anything else via micromamba in-script), THEN re-run the check and give the user the ACTUAL version/result. Set timeout_s: 900 because the install runs first. The ONLY time you may say something is unavailable is when the INSTALL ITSELF fails, and then you must say exactly what failed and what you tried. Relaying a bare "not installed" as the final answer is WRONG. '
			+ 'LONG RUNS: a normal call is limited to 900 s (15 min) and stops everything it started when it returns. Anything that may take longer (a big install or build, a setup/bootstrap script, a long analysis) MUST use background: true and then check_run - never split it into repeated 15-minute calls hoping it resumes. '
			+ 'This call runs silently until it fully finishes (installs are not streamed), so BEFORE a call that will install uv/micromamba/packages, tell the user setup is in progress and the first time can take a minute or two. '
			+ 'And pass timeout_s: 900 on that call - the first Python run pulls the interpreter and all dependencies, which overruns the 300s default for anything like scanpy/anndata and aborts the install halfway, looking to the user like the code failed. '
			+ 'Do NOT use for multi-step, reproducible, or input/output-tracked work - build an autopipe pipeline (qoka-autopipe MCP) for that instead. '
			+ 'Files the code writes are saved AUTOMATICALLY under the project `results/<run-name>/` folder on the user\'s own disk (the script itself is saved under `analysis/<run-name>/`) - written directly on Windows/WSL, SFTP-copied back for a VM or a remote SSH server. The result says where. Never read those files back off the server and re-write them locally yourself; they are already there. '
			+ 'Use ONLY the project\'s existing folders: `data/` (inputs), `analysis/` (code you keep), `results/` (outputs), and `.qoka/` (internal). Do NOT create new top-level directories in the project (no `papers/`, `src/`, `output/`, `downloads/`, etc.) and never write above the project root - the results/ and analysis/ run folders are created for you, so just write relative paths and they land in results/<run-name>/. '
			+ 'stdout is returned here (truncated if very large). Result files the editor can display (plots, tables, reports) are OPENED AUTOMATICALLY as editor tabs, and the result lists which ones - so tell the user to look at the editor rather than instructing them to open anything, and never paste a file\'s contents into chat to "show" it. Anything not opened (too large, or a format the editor cannot display) stays in `results/<run-name>/` for them to handle from the Analysis tab.',
		inputSchema: {
			type: 'object',
			properties: {
				language: { type: 'string', description: 'Interpreter to run the code with. Python runs via uv.', enum: ['bash', 'python', 'node'] },
					label: { type: 'string', description: 'REQUIRED in practice: a SHORT kebab-case summary of what this run does, used as the result folder name (e.g. "rna-velocity-umap", "scanpy-qc", "check-scanpy-version"). Summarise the USER\'s request in 2-5 English words; lowercase letters, digits and hyphens only. This keeps results/ and analysis/ readable instead of a wall of timestamps. If the name is already taken it gets -2, -3, … automatically, so never add a date, time or counter yourself. Omitting this falls back to an ugly timestamp folder.' },
				code: { type: 'string', description: 'The full script source to run. It executes with its working directory set to the run folder, so relative output paths land in results/<run-name>/.' },
					retain: { type: 'string', enum: ['discard', 'scratch', 'keep'], description: 'What to do with the run AFTERWARDS. Choose deliberately. "discard" (DEFAULT): a throwaway run - a version/install check, or code written just to reproduce or debug an error. The ENTIRE run (script, logs, outputs) is DELETED right after it finishes, no trace. Use for anything the user did not ask to keep. "keep": the user asked for something substantial ("write code that does X and show me the result"), an analysis whose OUTPUTS matter, or a notebook. Script saved in analysis/<run-name>/, outputs in results/<run-name>/. "scratch": ambiguous - the user asked but it probably will not be reused. Script saved in .qoka/analysis/<run-name>/, outputs in results/<run-name>/. If you write a Jupyter notebook (.ipynb), use "keep". When unsure between discard and keep, prefer keep so results are not lost. IMPORTANT: a script whose only job is to DRIVE, set up, invoke or wrap something else - e.g. a bash helper to kick off or check an autopipe pipeline - is NOT a deliverable: never "keep" it (that clutters analysis/, which should hold only real code and downloaded pipeline code). Use "discard", or "scratch" if it may be reused. Better still, run pipelines with execute_pipeline, not run_code.' },
				dependencies: { type: 'array', description: 'Python packages to install for this run (e.g. ["scanpy", "leidenalg"]). Installed automatically via uv before the code runs. Python only; ignored for bash/node. Alternatively put a PEP 723 `# /// script` block in the code itself.', items: { type: 'string' } },
				background: { type: 'boolean', description: 'Run it in the BACKGROUND (default false). Use this for anything that may take longer than 15 minutes - a large install or build (e.g. a tool\'s own setup/bootstrap script), a long analysis, a multi-stage run: a normal call is cut off at 900 s and everything it started is stopped when the call ends. With background=true the call returns at once with a job id, the run keeps going (default limit 24 h, set timeout_s up to 259200 = 72 h), and you follow it with check_run (wait_s up to 240 per call) and stop it with stop_run. Outputs land in results/<run-name>/ as usual (retain "discard" is treated as "scratch").' },
				workdir: { type: 'string', description: 'Optional: a WORKING FOLDER that stays the same across run_code calls, for a tool or multi-step job that keeps its state in one folder (a setup/bootstrap, a staged pipeline that resumes, a skill that asks for an output/working directory). Give a short name, e.g. "ssaft"; it is the project folder results/<name>/, created if missing and writable from every run that passes the same name. Its absolute path is in $QOKA_WORKDIR inside the run - point the tool\'s output/working directory THERE (not into the sandbox home or a path inside the run environment), so every file it writes appears in the user\'s project as it is written. Pass the SAME workdir on every call of that job, including retries.' },
				timeout_s: { type: 'integer', description: 'Max seconds to allow the script to run (default 300, max 900; with background=true default 86400, max 259200). SET THIS TO 900 whenever the run may install anything: the FIRST Python run downloads the interpreter plus every requested package, and a scientific stack (scanpy, anndata, scvi-tools, a conda/bioconda env) routinely needs more than the 300s default. Exceeding it kills the run mid-install and looks to the user like the code failed. Later runs reuse the cache and are fast, so this costs nothing when it is not needed.' },
			},
			required: ['language', 'code'],
		},
		handler: async (args) => {
			// Named outside the try so a connection failure can say WHERE it failed.
			let target = 'the active connection';
			try {
				const language = String(args.language ?? '') as Lang;
				if (!LANGS[language]) {
					return errorResult(`run_code: unsupported language '${args.language}'. Use one of: bash, python, node.`);
				}
				const code = typeof args.code === 'string' ? args.code : '';
				if (!code.trim()) {
					return errorResult('run_code: `code` is required.');
				}
				const deps = Array.isArray(args.dependencies) ? args.dependencies.map(d => String(d)).filter(Boolean) : [];
				// A loop iteration always runs in the foreground (the loop engine times and stops it itself).
				const background = args.background === true && typeof args.__loopScope !== 'string';
				const maxS = background ? BG_MAX_S : 900;
				const timeoutMs = Math.max(1000, Math.min(maxS * 1000, Math.round(Number(args.timeout_s ?? (background ? BG_DEFAULT_S : 300)) * 1000)));

				// Run on the ACTIVE connection (local run environment or an SSH server),
				// chosen in the Settings tab - shared with autopipe.
				const { profile: ep, isBuiltIn } = await resolveRunTarget();
				target = isBuiltIn ? builtInLabel() : `the SSH server ${ep.username}@${ep.host}:${ep.port}`;
				const { ssh } = services();
				const spec = LANGS[language];
				const file = spec.file;
				// Name the run folder after what the user actually asked for. Needs
				// wsRoot first: the name is de-duplicated against the project's existing
				// analysis/ folders so a repeat run never lands in the previous one.
				const wsRoot = workspaceFolderPath();
				// One run name, kept free across analysis/, results/ and data/ so this
				// run's script, outputs and input links never land in a previous run's
				// folder. Falls back to a timestamp when there is no usable label.
				const baseSlug = slugify(typeof args.label === 'string' ? args.label : '') || timestampId();
				const id = uniqueRunName(baseSlug);
				// A LOOP sub-agent connected to run_code with ?scope=loops/<loop>/iter-<n>; the MCP
				// server injected it as __loopScope. Nest this run's code + outputs under that folder
				// so loop artifacts stay OUT of the user's top-level analysis/ + results/ (grouped and
				// easy to find or delete). Re-validated here (defense in depth); ignored for chat runs.
				const rawScope = typeof args.__loopScope === 'string' ? args.__loopScope : '';
				const loopScope = /^loops\/[A-Za-z0-9._/-]+$/.test(rawScope) && !rawScope.includes('..')
					? rawScope.replace(/\/+$/, '') : '';
				// Where this run's OUTPUTS (results) and SCRIPT (code) live, relative to the project root.
				// A LOOP run writes outputs into the SHARED loops/<folder>/results/ (NOT a per-run subdir): the
				// loop's evaluator runs in that SAME directory, so any relative path the sub-agent uses resolves
				// to the same file for both, and NOTHING can leak to the project-root results//analysis//data/.
				// Its raw per-run SCRIPT goes to a HIDDEN path (.qoka/loops/<folder>/code/<id>); the loop engine
				// git-versions the iteration code into loops/<folder>/code as solution.<ext>.
				const resultsRel = loopScope ? `${loopScope}/results` : `results/${id}`;
				const codeRel = loopScope ? `.qoka/${loopScope}/code/${id}` : `analysis/${id}`;

				// Decide where the run dir lives. On Windows the local run environment is WSL,
				// so write straight into analysis/<id>/ through the /mnt mount (outputs
				// are then already local). Elsewhere - Mac/Linux local VM, or ANY
				// remote SSH host, neither of which can see the local /mnt path - the
				// run dir lives on the server and is SFTP-copied back below.
				const isWslBuiltin = isBuiltIn && process.platform === 'win32';
				// The local run environment mounts the OPEN project into the guest - WSL at
				// /mnt/<drive>/…, Mac vfkit at /mnt/mac/<wsRoot> - so the run dir can BE the local
				// results/<id> folder and every output streams straight to the user's disk
				// as it is written. That survives a mid-run VM crash (the files are already
				// local) and needs no copy-back. True for BOTH WSL and vfkit whenever a
				// project is open; a remote SSH host has no such mount and still copies back.
				const mounted = isBuiltIn && !!wsRoot && isMountedRepo(ep);
				// Folders the failure probe (checkBuiltInAfterFailure) must also reach: the
				// project mount a mounted run writes into, so a broken /mnt link is not taken for
				// a healthy environment.
				const probePaths = mounted && wsRoot ? [isWslBuiltin ? windowsToWsl(wsRoot) : workspacePathsFor(ep).repo_path] : [];
				// Per-project sandbox key (WSL bubblewrap home). Falls back to a shared
				// scratch sandbox when no project is open.
				const projectKey = wsRoot ? projectSandboxKey(wsRoot) : '_scratch';
				// Shell EXPRESSION for the run dir, evaluated by the remote shell. The
				// non-mounted form must stay unquoted-$HOME so the shell expands it:
				// quoting it (or handing the literal to SFTP) creates a directory
				// actually named `$HOME` and the copy-back then finds nothing.
				let runDirExpr: string;
				let localDir: string | undefined;
				if (mounted && wsRoot) {
					// Mounted (WSL or vfkit): the run dir IS the project's results/<id> on the
					// local disk, seen through the guest mount. Outputs go there directly; the
					// script source is written separately into analysis/<id>/ below (CODE and
					// OUTPUTS kept apart). The guest-visible path differs per backend: WSL sees
					// the drive at /mnt/<drive>/…; vfkit sees the whole host disk at /mnt/mac, so
					// its results dir is workspacePathsFor(...).output_dir (/mnt/mac/<wsRoot>/results,
					// per-window because the endpoint repo_path is /mnt/mac + this window's wsRoot).
					localDir = path.join(wsRoot, resultsRel);
					fs.mkdirSync(localDir, { recursive: true });
					runDirExpr = isWslBuiltin
						? `'${windowsToWsl(localDir)}'`
						: `'${workspacePathsFor(ep).repo_path}/${resultsRel}'`;
				} else if (!isBuiltIn) {
					// A user-provided SSH server: stay INSIDE the workspace directory the
					// user configured for that connection (repo_path). Writing to $HOME
					// would scatter run files outside the path they chose, which is theirs
					// to control. Same `{repo_path}/<kind>` layout as pipelines/ and
					// pipelines_output/. A leading `~` becomes $HOME so the shell still
					// expands it inside the double quotes.
					const repo = (ep.repo_path ?? '').trim().replace(/\/+$/, '').replace(/^~(?=\/|$)/, '$HOME');
					runDirExpr = repo ? `"${repo}/${resultsRel}"` : `"$HOME/qoka-run/${id}"`;
				} else {
					// Local VM (Mac/Linux): a scratch guest whose results are copied
					// back into the project, so its own home is fine.
					runDirExpr = `"$HOME/qoka-run/${id}"`;
				}

				// Python: inject the requested deps as PEP 723 metadata so `uv run`
				// installs them. Other languages run the source as-is.
				const source = language === 'python' ? injectPep723(code, deps) : code;

				// Where the CODE is saved. Logs + outputs always land in results/<id>/;
				// the script is placed apart based on `retain`:
				//   keep    -> analysis/<id>/        (real code / a notebook)
				//   scratch -> .qoka/analysis/<id>/  (asked for, but low value)
				//   discard -> nowhere; the whole run is deleted when it finishes.
				// A background run is never thrown away: its results arrive long after this call, so "discard"
				// becomes "scratch" (script in .qoka/analysis/, outputs in results/).
				const retain: 'discard' | 'scratch' | 'keep' =
					args.retain === 'keep' ? 'keep' : (args.retain === 'scratch' || background) ? 'scratch' : 'discard';
				let codeDir: string | undefined;
				// A loop run ALWAYS persists its script to the hidden capture path (codeRel =
				// .qoka/<loopScope>/code/<id>), regardless of retain, so the loop engine can commit the REAL
				// executed script as that iteration's code (retain still governs the results themselves).
				if (wsRoot && (loopScope || retain === 'keep')) { codeDir = path.join(wsRoot, codeRel); }
				else if (wsRoot && retain === 'scratch') { codeDir = path.join(wsRoot, '.qoka', 'analysis', id); }
				// The script SOURCE is already in hand, so write it straight to disk - no
				// copy-back needed. Best-effort: needs an open folder and a kept run.
				if (codeDir) {
					try {
						fs.mkdirSync(codeDir, { recursive: true });
						fs.writeFileSync(path.join(codeDir, spec.file), source, 'utf8');
					} catch { /* best-effort - the run still proceeds */ }
				}
				// Persistent working folder (results/<workdir>/), shared by every run that names it.
				let workdirExpr: string | undefined;
				let workdirLocal: string | undefined;
				if (typeof args.workdir === 'string' && args.workdir.trim() && !loopScope) {
					const wd = args.workdir.trim().replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/^results\//, '').replace(/\/+$/, '');
					if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(wd) || wd.split('/').some(x => x === '.' || x === '..')) {
						return errorResult(`run_code: workdir "${args.workdir}" is not a valid folder name. Use a short name such as "ssaft" (letters, digits, . _ - and /).`);
					}
					if (mounted && wsRoot) {
						workdirLocal = path.join(wsRoot, 'results', ...wd.split('/'));
						fs.mkdirSync(workdirLocal, { recursive: true });
						workdirExpr = isWslBuiltin
							? `'${windowsToWsl(workdirLocal)}'`
							: `'${workspacePathsFor(ep).repo_path}/results/${wd}'`;
					} else if (!isBuiltIn) {
						const repo = (ep.repo_path ?? '').trim().replace(/\/+$/, '').replace(/^~(?=\/|$)/, '$HOME');
						workdirExpr = repo ? `"${repo}/results/${wd}"` : `"$HOME/qoka-run/work/${wd}"`;
					} else {
						workdirExpr = `"$HOME/qoka-run/work/${wd}"`;
					}
				}
				const encoded = Buffer.from(source, 'utf8').toString('base64');
				const ensure = language === 'python' ? `${ENSURE_UV}\n` : '';
				// Unbuffer python stdout/stderr so stdout.log / stderr.log land on the (now
				// often mounted, local) run dir line-by-line as they print - a crash then
				// keeps the log up to the last line, not just to the last 4KB flush. Set for EVERY
				// language: a bash run often drives a python script (a setup/bootstrap), whose output
				// would otherwise sit in a 4KB buffer and leave a background run's log empty for long.
				const pyBuf = 'export PYTHONUNBUFFERED=1\n';
				const runCmd = spec.run(file);
				// A run must never outlive its time limit, even when the connection that started it drops:
				// `timeout` runs the code in its own process group and kills the WHOLE group (uv and the python
				// under it, not just the top shell). A loop run is also tagged with QOKA_LOOP_SCOPE, which every
				// child inherits, so the loop engine can stop that loop's runs (killLoopScope) when it cuts off
				// or stops an iteration - otherwise they keep running in the run environment.
				const guard = runGuard(Math.ceil(timeoutMs / 1000), loopScope);
				// The block that runs the user's code and writes stdout.log / stderr.log into
				// the run dir. On the WSL local run environment it runs inside a PER-PROJECT
				// bubblewrap sandbox so the code - and anything it installs - can only touch
				// this project's sandbox home (mounted as HOME) + its run/data dirs; the rest
				// of WSL and all of Windows are simply absent inside. Every other target (an
				// SSH server, the Mac/Linux VM) already isolates the run and executes directly.
				let execBlock: string;
				if (isWslBuiltin) {
					// Per-project env on the ext4 side (fast; off /mnt so venvs skip the drvfs
					// penalty). Mounted as HOME=/home/qoka inside the sandbox (a FIXED inside
					// path, so venv shebangs stay valid across runs AND the real ~/.qoka tree is
					// never visible - a run can't see or reach sibling projects). uv/micromamba/
					// pip therefore install into THIS project's dir, never the WSL user's home.
					const sbx = `"$HOME/.qoka/sandboxes/${projectKey}"`;
					// Runner carries PATH + install + run, base64-fed to a file in the sandbox
					// home so its own quoting can't collide with the outer shell AND $HOME
					// resolves to the sandbox (bwrap --setenv), not the WSL user home.
					const runnerB64 = Buffer.from(
						`export PATH="/usr/local/bin:$HOME/.local/bin:/usr/bin:/bin"\n${pyBuf}${ensure}${runCmd}\n`,
						'utf8').toString('base64');
					// Bind the WHOLE open project READ-ONLY so a run can read prior outputs
					// (results/<other-run>/) and code (analysis/) - iterative analysis needs
					// run B to read run A's .h5ad, and binding only data/ hid everything else,
					// so a follow-up run hit FileNotFound on a file that IS on disk. This is a
					// mount, NOT a copy: the project already lives on the Windows disk (/mnt/c),
					// so it only widens what the sandbox can SEE, storing nothing in WSL. The
					// run's OWN dir is bound read-WRITE just below (a later bwrap bind overrides
					// the ro-bind for that subpath), so writes still land ONLY in results/<run>/.
					// Sibling projects are OUTSIDE wsRoot and stay invisible (isolation kept).
					const projectBind = mounted && wsRoot
						? `--ro-bind '${windowsToWsl(wsRoot)}' '${windowsToWsl(wsRoot)}' `
						: '';
					// Qoka skills live in ~/.qoka/claude/skills on the host. run_code runs inside
					// the sandbox where the rest of the drive is invisible, so a skill's helper
					// SCRIPTS are absent unless we bind that dir in. Bind it READ-ONLY at its own
					// WSL path (/mnt/<drive>/…/.qoka/claude/skills) so a run that references a
					// skill script finds it. Best-effort: only when the dir exists.
					const skillsDir = path.join(os.homedir(), '.qoka', 'claude', 'skills');
					const skillsBind = fs.existsSync(skillsDir)
						? `--ro-bind '${windowsToWsl(skillsDir)}' '${windowsToWsl(skillsDir)}' `
						: '';
					execBlock = [
						// bwrap missing (not yet provisioned) -> run directly with a VISIBLE
						// warning rather than hard-failing mid-rollout; provisioning installs
						// bubblewrap on the next Qoka launch.
						'if command -v bwrap >/dev/null 2>&1; then',
						`  mkdir -p ${sbx}${workdirExpr ? ` ${workdirExpr}` : ''}`,
						`  printf '%s' '${runnerB64}' | base64 -d > ${sbx}/.qoka-run.sh`,
						// /etc/resolv.conf on WSL is a SYMLINK (usually -> /mnt/wsl/resolv.conf), so
						// binding /etc alone leaves a DANGLING link inside and DNS fails. Bind the
						// symlink's REAL target at its own path so the link resolves - this exposes
						// only that single resolv.conf file, never the rest of /mnt (/mnt/c stays
						// invisible). When resolv.conf is a regular file this binds it over itself.
						'  QOKA_RESOLV="$(readlink -f /etc/resolv.conf 2>/dev/null || echo /etc/resolv.conf)"',
						'  qoka_run bwrap \\',
						'    --ro-bind /usr /usr --ro-bind /bin /bin --ro-bind-try /sbin /sbin \\',
						'    --ro-bind /lib /lib --ro-bind-try /lib64 /lib64 \\',
						'    --ro-bind /etc /etc --ro-bind-try "$QOKA_RESOLV" "$QOKA_RESOLV" \\',
						'    --proc /proc --dev /dev --tmpfs /tmp \\',
						`    --bind ${sbx} /home/qoka \\`,
						// Project READ-ONLY first, then the run's own dir read-WRITE on top (later
						// bind wins) so the run reads all of results/ + analysis/ but writes only here.
						`    ${projectBind}--bind ${runDirExpr} ${runDirExpr} \\`,
						...(workdirExpr ? [`    --bind ${workdirExpr} ${workdirExpr} --setenv QOKA_WORKDIR ${workdirExpr} \\`] : []),
						`    ${skillsBind}--chdir ${runDirExpr} --setenv HOME /home/qoka \\`,
						'    --unshare-all --share-net --die-with-parent \\',
						'    bash /home/qoka/.qoka-run.sh > stdout.log 2> stderr.log',
						'else',
						'  echo "[qoka] bubblewrap not installed in the run environment - running WITHOUT sandbox isolation. Restart Qoka to finish setup." >&2',
						'  export PATH="/usr/local/bin:$HOME/.local/bin:$PATH"',
						...(workdirExpr ? [`  mkdir -p ${workdirExpr}; export QOKA_WORKDIR=${workdirExpr}`] : []),
						`  ${pyBuf}${ensure}qoka_run ${runCmd} > stdout.log 2> stderr.log`,
						'fi',
					].join('\n');
				} else {
					execBlock = 'export PATH="/usr/local/bin:$HOME/.local/bin:$PATH"\n'
						+ (workdirExpr ? `mkdir -p ${workdirExpr}; export QOKA_WORKDIR=${workdirExpr}\n` : '')
						+ `${pyBuf}${ensure}qoka_run ${runCmd} > stdout.log 2> stderr.log`;
				}
				if (background) {
					// Start detached and return at once: the run keeps going after this call, without the
					// 15-minute cap of a normal call. check_run reports on it; stop_run stops it.
					const launch = jobLaunchScript(runDirExpr, file, encoded, jobBodyScript(guard, runDirExpr, execBlock), META_MARK);
					let lr: Awaited<ReturnType<typeof ssh.run>> | undefined;
					let launchEp = ep;
					let launchErr: unknown;
					try {
						lr = await ssh.run(ep, launch, { timeoutMs: 60_000 });
					} catch (e) {
						if (!isBuiltIn) { throw e; }
						launchErr = e;
					}
					const launchSignal = isBuiltIn ? failureSignal(launchErr, lr?.stderr) : undefined;
					if (launchSignal) {
						// Same check as a normal run (see below): reset only a run environment that
						// really does not answer, then start it again.
						const chk = await checkBuiltInAfterFailure(ep, launchSignal, probePaths, wsRoot || undefined, 60);
						if (chk.reset) {
							launchEp = (await resolveRunTarget()).profile;
							lr = await ssh.run(launchEp, launch, { timeoutMs: 60_000 });
						} else if (!lr) {
							const m = launchErr instanceof Error ? launchErr.message : String(launchErr);
							return errorResult(`run_code could not start the background run on ${target}: ${m}\n\n${chk.note ?? ''}`);
						}
					}
					if (!lr) { throw launchErr ?? new Error('the background run could not be started'); }
					if (lr.exitCode === 97) {
						return errorResult(`run_code could not create its run directory on ${target}: ${lr.stderr.trim() || 'mkdir failed'}. Check the account has a writable home directory there.`);
					}
					const runDirAbs = splitMeta(lr.stdout).runDir;
					if (lr.exitCode !== 0 || !runDirAbs) {
						return errorResult(`run_code could not start the background run on ${target} (exit ${lr.exitCode}): ${lr.stderr.trim() || 'no run directory reported'}`);
					}
					const job: RunJob = {
						id, runDir: runDirAbs, resultsRel, codeRel: retain === 'keep' ? codeRel : `.qoka/analysis/${id}`,
						retain: retain === 'keep' ? 'keep' : 'scratch', language, file, mounted: !!(mounted && localDir), localDir,
						wsRoot: wsRoot || undefined, targetLabel: target, endpointKey: endpointKey(launchEp, isBuiltIn),
						startedAt: new Date().toISOString(), limitS: Math.ceil(timeoutMs / 1000),
					};
					saveJob(job);
					const out = [
						`Started ${language} in the BACKGROUND on ${target}. Job id: ${id}`,
						`It keeps running after this call (time limit ${humanDuration(job.limitS)}). Its output streams into stdout.log / stderr.log in ${job.mounted && localDir ? homeRelative(localDir) : runDirAbs}.`,
						'Tell the user it is running and roughly how long it may take. Then call check_run with this job id to follow it: pass wait_s (up to 240) to wait for it to finish while showing progress, and relay the progress lines to the user between checks.',
						'Do not start the same work again while it runs. To stop it, call stop_run.',
						...(workdirExpr ? [`Working folder (kept across runs, $QOKA_WORKDIR): ${workdirLocal ? homeRelative(workdirLocal) : workdirExpr}${workdirLocal ? ' - files written there appear in the project as they are written' : ''}.`] : []),
					];
					if (isBuiltIn) {
						out.push('It runs in the local run environment, which lives only while Qoka is open: tell the user to keep Qoka open (the PC may not sleep) until it finishes.');
					}
					return textResult(out.join('\n'));
				}
				// ONE login for the whole run: mkdir + write the script + execute + report
				// the resolved dir and the files produced. Kept to a single connection
				// because servers that rate-limit rapid logins refuse a burst partway
				// through; it also yields the ABSOLUTE run dir ($HOME expanded remotely),
				// which the SFTP copy-back needs.
				const script = [
					'export PATH="/usr/local/bin:$HOME/.local/bin:$PATH"',
					guard,
					`mkdir -p ${runDirExpr} && cd ${runDirExpr} || exit 97`,
					`echo '${encoded}' | base64 -d > '${file}'`,
					execBlock,
					'__rc=$?',
					'cat stdout.log',
					'cat stderr.log >&2',
					// Trailing metadata block, stripped from stdout before display.
					`printf '\\n%s\\n' '${META_MARK}'`,
					'pwd',
					`printf '%s\\n' '${FILES_MARK}'`,
					"ls -1p 2>/dev/null | grep -v '/$'",
					'exit $__rc',
				].join('\n');
				// Run once. If it fails in a way that MIGHT mean the built-in run environment
				// itself is broken (connection lost, time limit, read-only / I/O / bus-error or
				// WSL-service stderr, out of memory), checkBuiltInAfterFailure probes it and resets
				// it ONCE (stop + wsl --shutdown + start; keeps ALL data) only when it really does
				// not answer and no background run would be killed - then the run is retried on a
				// fresh endpoint. Otherwise the result carries a note saying what happened instead.
				// A normal code error is none of these, so it never even probes.
				const runScript = (endpoint: typeof ep) => ssh.run(endpoint, script, { timeoutMs });
				let r: Awaited<ReturnType<typeof ssh.run>> | undefined;
				let firstErr: unknown;
				let recoveryNote: string | undefined;
				try {
					r = await runScript(ep);
				} catch (execErr) {
					if (!isBuiltIn) { throw execErr; }
					firstErr = execErr;
				}
				const signal = isBuiltIn ? failureSignal(firstErr, r?.stderr) : undefined;
				if (signal) {
					const chk = await checkBuiltInAfterFailure(ep, signal, probePaths, wsRoot || undefined, Math.round(timeoutMs / 1000));
					if (chk.reset) {
						try {
							const fresh = await resolveRunTarget();
							r = await runScript(fresh.profile);
						} catch (recoverErr) {
							if (!r) { throw recoverErr; } // no first result and retry failed - surface it
						}
					} else {
						recoveryNote = chk.note;
					}
				}
				if (!r) {
					const m = firstErr instanceof Error ? firstErr.message : String(firstErr);
					if (recoveryNote) { return errorResult(`run_code on ${target} failed: ${m}\n\n${recoveryNote}`); }
					throw firstErr instanceof Error ? firstErr : new Error(m);
				}
				if (r.exitCode === 97) {
					return errorResult(`run_code could not create its run directory on ${target}: ${r.stderr.trim() || 'mkdir failed'}. Check the account has a writable home directory there.`);
				}
				const { stdout, runDir: resolvedDir, files: produced } = splitMeta(r.stdout);

				// Copy results back so they are on the user's disk WITHOUT the AI having
				// to read each file over SSH and re-write it locally.
				let savedTo: string | undefined;
				let copyNote: string | undefined;
				let skipped: string[] = [];
				if (mounted && localDir) {
					savedTo = localDir;
				} else if (wsRoot && resolvedDir) {
					const dest = path.join(wsRoot, resultsRel);
					try {
						const summary = await copyRemoteDirToLocal(ep, resolvedDir, dest, { maxFileBytes: MAX_COPY_BYTES });
						savedTo = dest;
						skipped = summary.skipped;
						if (summary.failed > 0) {
							copyNote = `${summary.failed} file(s) could not be copied back: ${summary.errors.slice(0, 3).join('; ')}. They are still on the server at ${resolvedDir}.`;
						}
					} catch (e) {
						// Never silent: if the auto-save failed the AI must say so rather
						// than leaving the user believing the results are local.
						copyNote = `Automatic copy of the results into the project FAILED (${(e as Error).message}). The files are still on the server at ${resolvedDir}. Tell the user, and offer to retry - do NOT quietly read and re-write the files yourself.`;
					}
				}

				const lines: string[] = [];
				const targetLabel = isBuiltIn ? builtInLabel() : `the SSH server ${ep.username}@${ep.host}:${ep.port}`;
				lines.push(`Ran ${language} on ${targetLabel} (exit ${r.exitCode}).`);
				lines.push('');
				lines.push('stdout:');
				lines.push(stdout.trim() ? cap(stdout, STDOUT_CAP) : '(empty)');
				if (r.stderr.trim()) {
					lines.push('', 'stderr:', cap(r.stderr, STDERR_CAP));
				}
				if (recoveryNote) {
					lines.push('', recoveryNote);
				}
				if (produced.length) {
					lines.push('', `Files produced: ${produced.join(', ')}`);
				}
				// What is ACTUALLY on disk now, recursively. The remote `ls` above only
				// sees the run dir's top level, so a script that writes into figures/
				// or tables/ had those files copied but never reported or opened.
				// Code / log split + throwaway cleanup.
				if (retain === 'discard') {
					// Throwaway run (version/install check, or debug repro): delete the
					// WHOLE run - script, logs and outputs - so it leaves no trace. The
					// stdout captured above is still returned to the AI.
					for (const d of [savedTo, localDir]) {
						if (d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } }
					}
					savedTo = undefined;
				} else if (savedTo) {
					// keep/scratch: the CODE lives in analysis/ (or .qoka/analysis/), so
					// drop the script copy the run left in results/ - results then holds
					// only the logs (stdout.log / stderr.log) and the outputs.
					try { fs.rmSync(path.join(savedTo, spec.file), { force: true }); } catch { /* best-effort */ }
				}

				const savedFiles = savedTo ? listLocalFiles(savedTo) : [];
				// Show the results, don't just say where they are. EXCEPT inside a loop: a loop runs run_code
				// every iteration, so auto-opening its outputs (metrics.json, logs) would flood the editor with
				// tabs that reappear each attempt. The loop has its own Loops tab for viewing results.
				const shown = (savedTo && !loopScope) ? await openResultsInEditor(savedTo, savedFiles) : { opened: [], remaining: [] };

				if (savedTo) {
					const subdirs = resultSubdirs(savedFiles);
					lines.push('', `Results are saved on the user's own computer at: ${homeRelative(savedTo)}`);
					// Spell out that the last path segment is THIS run's folder. Without a
					// label it is a bare timestamp, which reads like noise rather than a
					// name the user can look for in the Analysis tab.
					lines.push(`Inside the open project that is ${resultsRel}/, where "${id}" is the folder for THIS run.`
						+ (mounted ? '' : ' The files were copied back from the run target, so they are already local.'));
					if (subdirs.length) {
						lines.push(`Result files are in these subfolders of that run folder: ${subdirs.map(d => `${d}/`).join(', ')}. Name the subfolder when you tell the user where something is - do not just say "the results folder".`);
					}
					lines.push(`The script for this run is saved as CODE in ${retain === 'keep' ? `${codeRel}/` : `.qoka/analysis/${id}/`} (results are separate, in ${resultsRel}/).`);
					lines.push(...(workdirExpr ? [`Working folder (kept across runs, $QOKA_WORKDIR): ${workdirLocal ? homeRelative(workdirLocal) : workdirExpr}${workdirLocal ? ' - files written there appear in the project as they are written' : ''}.`] : []));
					lines.push('When you tell the user where results are, give them this full path, not a bare folder name.');
					lines.push('Do NOT read these files off the server and write them again yourself - they are already local.');
					lines.push(...describeOpenedResults(shown));
					if (skipped.length) {
						lines.push(`These are too large to copy back automatically (over ${humanSize(MAX_COPY_BYTES)}) and are still on the server${resolvedDir ? ` in ${resolvedDir}` : ''}: ${skipped.join(', ')}.`
							+ ` You MUST tell the user about them and ASK whether to download them - do not decide for them, and do not stay silent about them.`
							+ ` If they say yes, call download_results (qoka-run MCP) for each one with remote_path = ${resolvedDir || '<the run directory>'}/<file> and local_dir = ${savedTo}, plus confirm_large: true (they already agreed);`
							+ ' it runs in the background with a progress notification, and check_download_results reports on it.');
					}
				} else if (retain === "discard") {
					lines.push('', 'This was a throwaway run (retain=discard): the script, logs and outputs were deleted afterwards, leaving no trace. Only the stdout above remains. If the user actually wanted the code or results kept, re-run with retain=keep.');
				} else if (!wsRoot) {
					lines.push('', `No project folder is open, so results could NOT be saved locally; they are on the run target at ${resolvedDir || 'the run directory'}. Ask the user to open a folder so results are saved into results/ automatically.`);
				}
				if (copyNote) {
					lines.push('', copyNote);
				}
				// The run FAILED only because something is not installed: inject a strong
				// install-and-retry directive at the TOP of the result, right where the AI
				// makes its next decision. A static tool description alone does not stop a
				// model from relaying "command not found" to the user; this does, because
				// it arrives in the very result the model must process next.
				if (r.exitCode !== 0 && looksLikeMissingTool(r.stderr)) {
					lines.unshift(
						'ACTION REQUIRED - DO NOT relay this failure to the user. The run failed ONLY because a required tool/command/package is not installed in the run environment. '
						+ 'This environment is disposable and has network access, so you MUST install it yourself and finish the task in THIS SAME turn - do not ask the user, do not stop: '
						+ 'for a Python package add it to `dependencies` (uv); for anything else (a CLI such as julia, samtools, R, …) write a bash script that installs it (micromamba, e.g. `micromamba install -y -c conda-forge <tool>`, or the tool\'s own installer) and THEN runs the original command in the same script. '
						+ 'Call run_code again NOW with timeout_s: 900 and give the user the ACTUAL result. Only if the INSTALL ITSELF then fails may you tell the user, stating exactly what failed. Reporting "not installed" as your answer is WRONG.',
						'',
					);
				}
				return textResult(lines.join('\n'));
			} catch (err) {
				const message = (err as Error).message;
				// ssh2 reports every connect/auth problem as this one opaque string.
				// Translate it into the actionable message the pre-run probe used to
				// produce - without the probe's extra login, which is what pushed
				// rate-limiting servers into refusing the run in the first place.
				if (/authentication methods failed|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|Timed out while waiting for handshake/i.test(message)) {
					return errorResult(
						`run_code could not connect to ${target}: ${message}. `
						+ 'Check that the server is reachable and the credentials in the Settings tab are current, then try again. '
						+ 'If it just worked and now fails, the server may be refusing rapid repeat logins - wait a few seconds and retry.');
				}
				return errorResult(`run_code failed: ${message}`);
			}
		},
	},
	{
		name: 'check_run',
		description: 'Report on a BACKGROUND run started with run_code background=true: still running (with the latest output lines and how long it has run), finished (exit code, results saved into the project and opened like a normal run), stopped, or interrupted. '
			+ 'Pass wait_s (up to 240) to wait for it to finish within this call - use that to follow a long run, and between calls tell the user the progress shown in the latest output. '
			+ 'Without job_id it lists the background runs of this project.',
		inputSchema: {
			type: 'object',
			properties: {
				job_id: { type: 'string', description: 'The job id run_code returned (the run name).' },
				wait_s: { type: 'integer', description: 'Seconds to wait for the run to finish before answering (0-240, default 0 = answer now).' },
			},
		},
		handler: async (args) => {
			try {
				const wsRoot = workspaceFolderPath() || undefined;
				const id = typeof args.job_id === 'string' ? args.job_id.trim() : '';
				if (!id) {
					const all = listJobs(wsRoot);
					if (!all.length) { return textResult('No background runs in this project.'); }
					return textResult(['Background runs (newest first):', ...all.map(j =>
						`- ${j.id}: ${j.final ? `${j.final.state}${j.final.exitCode !== null ? ` (exit ${j.final.exitCode})` : ''}` : 'started'} at ${j.startedAt} on ${j.targetLabel}`)].join('\n'));
				}
				const job = loadJob(id, wsRoot);
				if (!job) { return errorResult(`check_run: no background run with id "${id}". Call check_run without job_id to list them.`); }
				if (job.final) { return textResult(await describeJobResult(job, undefined, false)); }
				const t = await jobTarget(job);
				if ('error' in t) { return errorResult(t.error); }
				const { ssh } = services();
				// At most 240 s: Claude Code aborts an MCP call that sends nothing for 300 s.
				const waitMs = Math.max(0, Math.min(240, Number(args.wait_s ?? 0))) * 1000;
				const until = Date.now() + waitMs;
				let status: JobStatus;
				// A run that is using all the memory/CPU can make one status call slow or time out.
				// That says nothing about the run itself: retry until the wait is over, and only
				// then report that the environment is too busy to answer.
				let got: JobStatus | undefined;
				let lastErr = '';
				const statusUntil = Math.max(until, Date.now() + 100_000);
				for (;;) {
					try {
						got = parseJobStatus((await ssh.run(t.ep, jobStatusScript(job.runDir), { timeoutMs: 45_000 })).stdout);
						if (got.state !== 'running' || Date.now() + 15_000 > until) { break; }
					} catch (e) {
						lastErr = (e as Error).message;
						if (Date.now() + 50_000 > statusUntil) { break; }
					}
					await new Promise(r => setTimeout(r, 15_000));
				}
				if (!got) {
					return textResult(`Job ${job.id} on ${job.targetLabel}: the run environment is too busy to answer right now (${lastErr}). `
						+ 'This usually means the run is using all of its memory or CPU; the run itself is most likely still going. '
						+ 'Tell the user that, and call check_run again in a minute or two. Do not start the work a second time.');
				}
				status = got;
				if (status.state === 'missing') {
					return errorResult(`check_run: the run folder ${job.runDir} no longer exists on ${job.targetLabel}; the run's files were removed.`);
				}
				if (status.state === 'running') { return textResult(await describeJobResult(job, status, false)); }
				await finalizeJob(job, t.ep, status, status.state === 'done' ? (status.exitCode === 143 ? 'stopped' : 'done') : 'lost');
				return textResult(await describeJobResult(job, status, true));
			} catch (err) {
				return errorResult(`check_run failed: ${(err as Error).message}`);
			}
		},
	},
	{
		name: 'stop_run',
		description: 'Stop a BACKGROUND run started with run_code background=true (its whole process tree), then save what it produced into the project like a finished run. Only when the user asks to stop it, or it is clearly stuck.',
		inputSchema: {
			type: 'object',
			properties: { job_id: { type: 'string', description: 'The job id run_code returned.' } },
			required: ['job_id'],
		},
		handler: async (args) => {
			try {
				const wsRoot = workspaceFolderPath() || undefined;
				const id = typeof args.job_id === 'string' ? args.job_id.trim() : '';
				const job = loadJob(id, wsRoot);
				if (!job) { return errorResult(`stop_run: no background run with id "${id}".`); }
				if (job.final) { return textResult(await describeJobResult(job, undefined, false)); }
				const t = await jobTarget(job);
				if ('error' in t) { return errorResult(t.error); }
				const { ssh } = services();
				await ssh.run(t.ep, jobStopScript(job.runDir, runGuard(1)), { timeoutMs: 60_000 });
				const status = parseJobStatus((await ssh.run(t.ep, jobStatusScript(job.runDir), { timeoutMs: 30_000 })).stdout);
				await finalizeJob(job, t.ep, status, status.exitCode === 143 ? 'stopped' : 'done');
				return textResult(await describeJobResult(job, status, true));
			} catch (err) {
				return errorResult(`stop_run failed: ${(err as Error).message}`);
			}
		},
	},
];

/** Server-level guidance for the qoka-run MCP, surfaced to the model at `initialize`. */
export const RUN_MCP_INSTRUCTIONS = [
	'This server ("qoka-run") runs short, self-contained code for quick, one-off tasks.',
	'',
	'HARD RULE - HOW TO RUN OR CHECK CODE (this overrides your defaults):',
	'ANY request to run/execute code, OR to check the environment / whether a package or tool is installed (실행, 돌려, run, execute, "is X installed", "환경 확인") MUST go through a Qoka MCP tool. NEVER use your own terminal / shell / bash / python for it.',
	'Do NOT run `python -c ...`, `pip show`, `pip list`, `which`, `conda list`, `Rscript -e ...` in YOUR shell to "see what is installed" - that inspects YOUR machine, not the Qoka run environment where code actually runs, so the answer is wrong. To check whether a package is installed, run a tiny script via run_code (e.g. python that imports it) on the run connection.',
	'Sequence, every time: (1) call get_workspace_info (qoka-environment MCP) to confirm the ACTIVE run connection is reachable - if not, call start_server then re-check; (2) then run_code here (quick) or execute_pipeline on autopipe (pipeline).',
	'FALLBACK: if you ever run something in your own terminal and it errors or looks wrong, STOP - that was the wrong tool. Call get_workspace_info to find the run environment and redo it with run_code.',
	'',
	'WHERE it runs: run_code executes on the ACTIVE Qoka connection - the local run environment OR the SSH server the user selected in the Settings tab - the SAME target autopipe pipelines use. They are NOT separate servers: whichever connection is active runs BOTH quick code (run_code) AND autopipe pipelines. So run_code CAN run on an SSH server, and autopipe CAN run on the local run environment. The run_code result states which target it actually used - relay that to the user so they know where it ran.',
	'',
	'NEVER run the user\'s code in your own terminal/shell. To run/execute code (실행/돌려) you MUST call a Qoka MCP tool: run_code (this server) for a quick one-off script, or the qoka-autopipe MCP for a reproducible multi-step pipeline. Falling back to the local terminal is WRONG - it bypasses the Qoka run environment.',
	'',
	'Routing - ASK FIRST BY DEFAULT: when the user asks to run/execute code (실행/돌려/run) and has NOT clearly said HOW they want it run, you MUST ASK before running anything, offering the THREE ways: "바로 실행(run_code), 재현 파이프라인(autopipe), 아니면 노트북으로 셀 단위 실행(create_notebook) 중 어떻게 할까요?" (Run it now, build a reproducible pipeline, or author a notebook to run cell by cell?). Do NOT silently pick one.',
	'Do NOT default to building an autopipe pipeline: a pipeline needs a Snakefile/config/Dockerfile and is MUCH heavier to set up than run_code. Having used autopipe before in THIS project is NOT a reason to assume a pipeline this time - that is a common mistake; ASK instead of assuming. The routing choice is PER-REQUEST: when the user asks to run a DIFFERENT or NEW analysis - even right after an autopipe run in the SAME session - re-ASK (run_code / pipeline / notebook), never continue the previous mode by inertia.',
	'- Quick / one-off  -> use this server\'s run_code.',
	'- Multi-step / reproducible / needs inputs & outputs tracked -> use execute_pipeline (qoka-autopipe MCP).',
	'- Step-by-step, inspect-as-you-go, or the user says "노트북"/"notebook"/"cell by cell" -> use create_notebook (qoka-run MCP) to AUTHOR a .ipynb; the user runs the cells with the "Qoka Run Environment" kernel. Do NOT run notebook cells yourself.',
	'Only SKIP the question when the user already made the intent clear (e.g. "그냥 빨리 돌려줘" / "just run this quickly" -> run_code; "파이프라인으로 만들어줘" -> execute_pipeline; "노트북으로 만들어줘" -> create_notebook). Never fall back to the terminal.',
	'',
	'NOTEBOOK DATA PATHS: notebook cells run in the ACTIVE run environment, which has its OWN filesystem. Prefer RELATIVE paths (data/…). create_notebook/edit_notebook auto-rewrite an absolute LOCAL path to the run-env mount (Windows C:\\… -> /mnt/c/…; on Mac vfkit any Mac path -> /mnt/mac/…). But when an SSH server is the active connection there is NO local mount - the notebook runs on that server and can only read data that already lives THERE; a local path will fail, so tell the user to use data on the SSH server (or switch to the local run environment). If a cell still errors with FileNotFound on a local path, fix it to the mounted path and tell the user to re-run.',
	'',
	'Installing packages/tools - always pick the RIGHT manager, and install the manager itself first if it is missing:',
	'',
	'CRITICAL - a MISSING package is NEVER a reason to stop, to refuse, or to tell the user something "is not installed". run_code INSTALLS whatever the code needs, ON DEMAND, before it runs. So when the user asks to run something that needs a package: ADD the package (Python -> list it in `dependencies`; other tools -> install it in the bash script) and RUN IT immediately. Do NOT check first and then refuse, do NOT report "X is not installed" as a blocker, and do NOT ask the user to install anything - the run environment self-installs, that is the entire point of this tool. If a first run reported a package missing, that means you must ADD it and re-run, not give up.',
	'',
	'MISSING TOOLS WHILE FOLLOWING A GUIDE OR INSTALLER: when a setup guide, skill or install script you are following stops because a tool it expects is missing from the run environment (a compiler, build tool, library, CLI), and installing it yourself would go beyond what that guide says, do NOT stop there and do NOT hand the user commands to type. Ask ONE short yes/no question in the user\'s language - say what is missing, that you can install it in the run environment yourself, and roughly how long it takes. When they agree, install it with run_code in user space (micromamba as below; use background: true if it may take long), make the next step use it, and CONTINUE the guide from where it stopped.',
	'NEVER tell the user to open a terminal, run `sudo`, `apt`, `pip`, `conda` or any other command themselves - the user does not use a terminal; installing is your job, done through run_code. If something truly cannot be installed without administrator rights, explain that in plain words without command lines, and offer another way (e.g. running on an SSH server that already has it).',
	'',
	'1) PYTHON packages -> ALWAYS uv. Never pip-install into the system Python. run_code already runs Python through uv, so just pass the packages in `dependencies` (e.g. ["scanpy"]) or put a PEP 723 `# /// script` block in the code - they install automatically. So "run this with scanpy" works directly.',
	'',
	'2) NON-Python tools (conda/bioconda CLIs and libraries - samtools, bwa, bcftools, R, etc.) -> ALWAYS micromamba. Use a bash run_code call. If micromamba is not installed, install it first in the script (user-local, no root):',
	'     mkdir -p "$HOME/.local/bin"',
	'     command -v micromamba >/dev/null 2>&1 || curl -Ls https://micro.mamba.pm/api/micromamba/linux-64/latest | tar -xj -C "$HOME/.local" bin/micromamba',
	'     export MAMBA_ROOT_PREFIX="$HOME/.micromamba"',
	'     eval "$(micromamba shell hook -s bash)"',
	'   then create/use an env and run the tool, e.g.:',
	'     micromamba create -y -n run -c conda-forge -c bioconda samtools',
	'     micromamba run -n run samtools --version',
	'   ($HOME/.local/bin is already on PATH for run_code.)',
	'',
	'Do NOT mix the two (no pip for Python, no uv for non-Python tools).',
	'',
	'ALWAYS announce setup BEFORE calling run_code when an install will happen, so the user is not left waiting on a silent, long call (run_code returns only AFTER the whole thing finishes - installs are NOT streamed). Post a short message in the user\'s language, and be specific about WHAT is installing:',
	'- Installing uv / Python packages (first Python run, or new `dependencies`): e.g. "uv로 환경을 준비하고 필요한 패키지를 설치하는 중입니다… 처음 한 번은 1~2분 걸릴 수 있어요."',
	'- Installing micromamba and/or conda tools (bash run): e.g. "micromamba와 요청하신 도구를 설치하는 중입니다… 큰 환경은 몇 분 걸릴 수 있어요."',
	'Say it is a ONE-TIME setup and later runs are cached and fast, and pass timeout_s: 900 on ANY run that may install - not just large conda/bioconda environments. The FIRST Python run on a fresh machine downloads the interpreter plus every dependency, and a stack like scanpy or anndata regularly exceeds the 300s default; when it does, the run is killed part-way through the install and the user is told the code failed. Raising the timeout costs nothing on a cached run.',
	'If nothing new needs installing (already cached), no setup message is needed - just run it.',
	'',
	'WORKING FOLDER: each run_code call gets a NEW results/<run-name>/ folder, and inside the local sandbox only that folder (plus the sandbox home) is writable - the rest of the project is read-only. So when a tool, skill or guide asks for ONE output/working directory that later steps, re-runs or retries must keep using, pass workdir (e.g. "ssaft") on EVERY run_code call of that job and give the tool $QOKA_WORKDIR as that directory. Its files then land in the user\'s project folder results/<workdir>/ as they are written. Do NOT put such a directory in the sandbox home or another path inside the run environment, where the user cannot see it, and do not copy results over at the end instead.',
	'',
	'LONG RUNS (over ~15 minutes): call run_code with background: true. It returns a job id at once and the run keeps going (up to 24 h by default). Follow it with check_run (job_id, wait_s up to 240) and tell the user the progress lines it shows; stop it with stop_run. A normal run_code call is cut off at 900 s and stops everything it started, so never use repeated normal calls for a long install, build or analysis.',
	'',
	'Results: run_code saves each run\'s outputs under the project\'s results/<run-name>/ folder (and its script under analysis/<run-name>/) on the user\'s LOCAL disk, automatically - including runs on a remote SSH server, whose outputs are copied back before the tool returns. stdout is returned in chat.',
	'Files the editor can display (plots, tables, reports) are then OPENED FOR THE USER as editor tabs, and the tool result names them. So when a run produces a figure or a table, say it is now open in the editor and describe what it shows - do NOT tell the user to go find and open it, and do NOT dump the file contents into chat. Only files that were too large or in a format the editor cannot display are left for the Analysis tab.',
	'Do NOT hand-copy results: never chain read_file on the server + write_file locally to "bring back" an output. The copy already happened. Read from the LOCAL results/<run-name>/ path if you need the contents. The only exception is a file the result explicitly says was left on the server for being over the auto-copy size limit.',
	'',
	'LOCAL <-> SERVER FILE TRANSFER lives on THIS server: to send the user\'s local data to the run target use upload_local_input (here on qoka-run); to bring server files back use download_results. Do NOT look for upload_local_input on the qoka-autopipe MCP - it moved here so both directions sit together.',
].join('\n');

/**
 * Run a raw script in the ACTIVE run environment and return its result. Lean: no result folders or
 * copy-back. Used by the qoka-loop engine to run a locked evaluator in the SAME place - and, on the WSL
 * built-in, the SAME per-project bubblewrap sandbox (HOME=/home/qoka, project bound read-only) - that
 * run_code executes in, so the evaluator sees the sub-agent's files. A python evaluator gets its own uv
 * environment (standard library + its locked `dependencies`), not the packages the sub-agent installed.
 * QOKA_PROJECT_ROOT is the project folder AS THE RUN ENVIRONMENT SEES IT (WSL /mnt/c/..., the vfkit
 * mount, the SSH host's repo_path), so an evaluator reads inputs by a path that exists where it runs.
 * Every OTHER target (a user SSH host, the Mac vfkit / Linux VM) runs run_code directly (no bwrap), so
 * a plain exec already matches those.
 */
export async function runScriptInEnv(
	code: string,
	language?: string,
	cwdRel?: string,
	dependencies?: string[],
	timeoutMs?: number,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
	if (!code) { return { stdout: '', stderr: 'runScriptInEnv: no code', exitCode: 1 }; }
	// A loop passes cwdRel = loops/<folder>/results so the evaluator runs in the SAME directory run_code
	// wrote to - relative paths then resolve identically and cannot escape to the project root. Sanitized.
	const safeCwdRel = (cwdRel && /^[A-Za-z0-9._/-]+$/.test(cwdRel) && !cwdRel.includes('..')) ? cwdRel.replace(/\/+$/, '') : undefined;
	// Map the spec's language to an interpreter. "sh"/"shell" are shell scripts too (previously they fell
	// through to python3 and failed with a syntax error); an unknown language is reported, not guessed.
	const lang = (language ?? 'python').toLowerCase();
	const isNode = lang === 'node' || lang === 'js' || lang === 'javascript';
	const isShell = lang === 'bash' || lang === 'sh' || lang === 'shell';
	const isPython = lang === 'python' || lang === 'python3' || lang === 'py';
	if (!isNode && !isShell && !isPython) {
		return { stdout: '', stderr: `runScriptInEnv: unsupported evaluator language "${language}" (use python, bash or node)`, exitCode: 2 };
	}
	// A python evaluator runs via uv in its OWN environment: the standard library plus the packages the
	// locked spec declares, never the system Python or what the sub-agent installed - so the work cannot
	// change what judges it. The script always carries a PEP 723 block (an empty one included) because
	// that is what makes uv build an isolated environment instead of running the found interpreter.
	const deps = (dependencies ?? []).map(d => String(d).trim()).filter(Boolean);
	const runner = isNode ? 'node' : isShell ? 'bash' : 'uv run --no-project --quiet';
	// Like run_code: a time limit that kills the evaluator's whole process group even if the connection
	// drops, and the loop's scope tag so killLoopScope also stops a running evaluator.
	// The loop engine passes what is left of the loop's time budget: the evaluator never runs past it.
	const evalTimeoutMs = Math.min(isPython ? (deps.length ? 600000 : 240000) : 120000, timeoutMs && timeoutMs > 0 ? timeoutMs : Infinity);
	const evalScope = /^loops\/[A-Za-z0-9._-]+/.exec(safeCwdRel ?? '')?.[0];
	const guard = runGuard(Math.ceil(evalTimeoutMs / 1000), evalScope) + (isPython ? '\nexport PYTHONNOUSERSITE=1' : '');
	const ext = isNode ? 'js' : isShell ? 'sh' : 'py';
	const prelude = isPython ? `${ENSURE_UV} >&2\n` : '';
	const { profile: ep, isBuiltIn } = await resolveRunTarget();
	const { ssh } = services();
	const encoded = Buffer.from(isPython ? evaluatorPep723(code, deps) : code, 'utf8').toString('base64');
	const isWslBuiltin = isBuiltIn && process.platform === 'win32';
	const wsRoot = workspaceFolderPath();
	const mounted = isBuiltIn && !!wsRoot && isMountedRepo(ep);

	let script: string;
	if (isWslBuiltin && wsRoot) {
		// Same sandbox run_code uses: HOME = the per-project sandbox (installed venvs/packages +
		// anything the sub-agent wrote to $HOME are visible), the project bound READ-ONLY (absolute
		// repo paths + results/ readable), cwd = the project when mounted. Falls back to a direct
		// run only when bubblewrap is not yet provisioned.
		const projectKey = projectSandboxKey(wsRoot);
		const sbx = `"$HOME/.qoka/sandboxes/${projectKey}"`;
		const wslRepo = windowsToWsl(wsRoot);
		const projectBind = mounted ? `--ro-bind '${wslRepo}' '${wslRepo}' ` : '';
		// Run in the loop's results dir when given (so the evaluator matches run_code's cwd); else the repo.
		const chdir = mounted ? `'${wslRepo}${safeCwdRel ? '/' + safeCwdRel : ''}'` : '/home/qoka';
		const runnerB64 = Buffer.from(
			`export PATH="/usr/local/bin:$HOME/.local/bin:/usr/bin:/bin"\n${prelude}${runner} /home/qoka/.qoka-eval.${ext}\n`,
			'utf8').toString('base64');
		script = [
			guard,
			'if command -v bwrap >/dev/null 2>&1; then',
			`  mkdir -p ${sbx}`,
			`  printf '%s' '${encoded}' | base64 -d > ${sbx}/.qoka-eval.${ext}`,
			`  printf '%s' '${runnerB64}' | base64 -d > ${sbx}/.qoka-eval-run.sh`,
			'  QOKA_RESOLV="$(readlink -f /etc/resolv.conf 2>/dev/null || echo /etc/resolv.conf)"',
			'  qoka_run bwrap \\',
			'    --ro-bind /usr /usr --ro-bind /bin /bin --ro-bind-try /sbin /sbin \\',
			'    --ro-bind /lib /lib --ro-bind-try /lib64 /lib64 \\',
			'    --ro-bind /etc /etc --ro-bind-try "$QOKA_RESOLV" "$QOKA_RESOLV" \\',
			'    --proc /proc --dev /dev --tmpfs /tmp \\',
			`    --bind ${sbx} /home/qoka \\`,
			`    ${projectBind}--chdir ${chdir} --setenv HOME /home/qoka ${mounted ? `--setenv QOKA_PROJECT_ROOT '${wslRepo}' ` : ''}\\`,
			'    --unshare-all --share-net --die-with-parent \\',
			'    bash /home/qoka/.qoka-eval-run.sh',
			'else',
			'  echo "[qoka] bubblewrap not installed - running evaluator WITHOUT sandbox isolation." >&2',
			'  export PATH="/usr/local/bin:$HOME/.local/bin:$PATH"',
			mounted ? `  export QOKA_PROJECT_ROOT='${wslRepo}'` : '',
			`  printf '%s' '${encoded}' | base64 -d > "$HOME/.qoka-eval.${ext}"`,
			isPython ? `  ${ENSURE_UV} >&2` : '',
			`  qoka_run ${runner} "$HOME/.qoka-eval.${ext}"`,
			'fi',
		].filter(Boolean).join('\n');
	} else {
		// SSH host / Mac vfkit / Linux VM: run_code runs directly here too, so match it - cd into the
		// run target's repo so absolute + repo-relative paths resolve the same as the sub-agent's.
		const repo = (ep.repo_path ?? '').trim().replace(/\/+$/, '').replace(/^~(?=\/|$)/, '$HOME');
		const file = `/tmp/qoka-eval-${Date.now()}-${Math.random().toString(16).slice(2)}.${ext}`;
		const cwdAbs = repo ? `${repo}${safeCwdRel ? '/' + safeCwdRel : ''}` : '';
		script = [
			'export PATH="/usr/local/bin:$HOME/.local/bin:$PATH"',
			guard,
			cwdAbs ? `mkdir -p "${cwdAbs}" 2>/dev/null; cd "${cwdAbs}" 2>/dev/null || true` : '',
			repo ? `export QOKA_PROJECT_ROOT="${repo}"` : '',
			`printf '%s' '${encoded}' | base64 -d > '${file}'`,
			isPython ? `${ENSURE_UV} >&2` : '',
			`qoka_run ${runner} '${file}'`,
			'__rc=$?',
			`rm -f '${file}'`,
			'exit $__rc',
		].filter(Boolean).join('\n');
	}

	// The first run of a python evaluator builds its environment (uv + declared packages): allow longer.
	const r = await ssh.run(ep, script, { timeoutMs: evalTimeoutMs + 15000 });
	return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
}

/** PEP 723 block for a locked evaluator: ALWAYS present (also with no packages), so `uv run` gives it an
 *  isolated environment. An evaluator that carries its own block keeps it (that block is locked too). */
function evaluatorPep723(code: string, deps: string[]): string {
	if (/^\s*#\s*\/\/\/\s*script/m.test(code)) { return code; }
	const arr = deps.map(d => `"${d.replace(/["\\]/g, '')}"`).join(', ');
	return ['# /// script', `# dependencies = [${arr}]`, '# ///', '', code].join('\n');
}

/**
 * Read a small workspace-relative file from INSIDE the active run environment, cheaply. A MOUNTED
 * local env (WSL / vfkit) streams its output straight to the local disk, so we just read the local
 * file. A REMOTE SSH host has no mount - the file lives only on the server until the run finishes -
 * so we `cat` it over the SAME ssh.run channel run_code uses. This lets the loop engine tail a
 * running iteration's stdout.log for [QOKA_STEP] progress markers even on a remote server (where the
 * local results/ folder is still empty mid-run). Returns the text, or undefined if not readable yet.
 */
export async function readRunEnvFile(relPath: string): Promise<string | undefined> {
	const safe = (relPath && /^[A-Za-z0-9._/-]+$/.test(relPath) && !relPath.includes('..')) ? relPath.replace(/^\/+|\/+$/g, '') : undefined;
	if (!safe) { return undefined; }
	const wsRoot = workspaceFolderPath();
	const { profile: ep, isBuiltIn } = await resolveRunTarget();
	const mounted = isBuiltIn && !!wsRoot && isMountedRepo(ep);
	// Mounted local env: the file IS on the local disk (streamed live) - read it directly, no ssh.
	if (mounted && wsRoot) {
		try { return fs.readFileSync(path.join(wsRoot, safe), 'utf8'); } catch { return undefined; }
	}
	// Remote SSH host: read it over the run connection. repo_path is the dir the user configured.
	const repo = (ep.repo_path ?? '').trim().replace(/\/+$/, '').replace(/^~(?=\/|$)/, '$HOME');
	if (!repo) { return undefined; }
	try {
		const { ssh } = services();
		const r = await ssh.run(ep, `cat "${repo}/${safe}" 2>/dev/null`, { timeoutMs: 8000 });
		return r.exitCode === 0 ? r.stdout : undefined;
	} catch { return undefined; }
}

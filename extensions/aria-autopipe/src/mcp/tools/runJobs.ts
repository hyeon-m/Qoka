/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';

/**
 * Background ("long") runs for qoka-run: run_code with background=true starts the run detached
 * from the SSH call (setsid + nohup), so it is not bound by the 15-minute limit of a normal call
 * and is not stopped when the call returns. check_run reports on it, stop_run stops it.
 *
 * The run dir holds the job's state files, so any later SSH call can read it:
 *   .qoka-job.sh     the job script
 *   .qoka-job-pid    pid of the detached job shell
 *   .qoka-job-rid    QOKA_RUN_ID every process of the run carries (used to stop the whole tree)
 *   .qoka-job-start  start time (epoch seconds)
 *   .qoka-job-exit   exit code, written when the run ends (absent while it runs)
 * Pure builders and the job registry live here (no vscode imports) so they can be tested alone.
 */

export interface RunJob {
	id: string;
	/** Absolute run dir on the run target (as `pwd` printed it). */
	runDir: string;
	resultsRel: string;
	codeRel: string;
	retain: 'scratch' | 'keep';
	language: string;
	file: string;
	/** The run dir IS the local results folder (WSL / vfkit mount): no copy-back needed. */
	mounted: boolean;
	localDir?: string;
	wsRoot?: string;
	targetLabel: string;
	endpointKey: string;
	startedAt: string;
	limitS: number;
	final?: { state: 'done' | 'lost' | 'stopped'; exitCode: number | null; finishedAt: string; savedTo?: string; skipped?: string[]; copyNote?: string };
}

export const JOB_STATE_MARK = 'QOKA_JOB_STATE=';
export const JOB_OUT_MARK = '<<<QOKA-JOB-STDOUT>>>';
export const JOB_ERR_MARK = '<<<QOKA-JOB-STDERR>>>';
export const JOB_FILES_MARK = '<<<QOKA-JOB-FILES>>>';
export const JOB_STATE_FILES = ['.qoka-job.sh', '.qoka-job-pid', '.qoka-job-rid', '.qoka-job-start', '.qoka-job-exit', '.qoka-job-exit.tmp'];

/** Single-quote a string for sh. */
export function shq(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The detached job: the same guard + exec block run_code uses, then the exit code into .qoka-job-exit.
 * `runDirExpr` is the shell expression for the run dir (may contain $HOME).
 */
export function jobBodyScript(guard: string, runDirExpr: string, execBlock: string): string {
	return [
		'export PATH="/usr/local/bin:$HOME/.local/bin:$PATH"',
		guard,
		`cd ${runDirExpr} || exit 97`,
		'printf "%s\\n" "$QOKA_RID" > .qoka-job-rid',
		'date +%s > .qoka-job-start',
		execBlock,
		'__rc=$?',
		'printf "%s\\n" "$__rc" > .qoka-job-exit.tmp && mv -f .qoka-job-exit.tmp .qoka-job-exit',
	].join('\n');
}

/**
 * The launcher one SSH call runs: create the run dir, write the code and the job script, start the job
 * in its own session (so it outlives this SSH call), and print `metaMark` + the absolute run dir.
 */
export function jobLaunchScript(runDirExpr: string, file: string, codeB64: string, jobBody: string, metaMark: string): string {
	const jobB64 = Buffer.from(jobBody, 'utf8').toString('base64');
	return [
		'export PATH="/usr/local/bin:$HOME/.local/bin:$PATH"',
		`mkdir -p ${runDirExpr} && cd ${runDirExpr} || exit 97`,
		`printf '%s' '${codeB64}' | base64 -d > '${file}'`,
		`printf '%s' '${jobB64}' | base64 -d > .qoka-job.sh`,
		'rm -f .qoka-job-exit .qoka-job-exit.tmp',
		// setsid: own session, so the SSH session ending (SIGHUP to its group) does not reach the job.
		// macOS SSH hosts have no setsid; nohup alone still ignores SIGHUP there.
		'if command -v setsid >/dev/null 2>&1; then',
		'  setsid nohup bash .qoka-job.sh >/dev/null 2>&1 < /dev/null &',
		'else',
		'  nohup bash .qoka-job.sh >/dev/null 2>&1 < /dev/null &',
		'fi',
		'printf "%s\\n" "$!" > .qoka-job-pid',
		`printf '\\n%s\\n' '${metaMark}'`,
		'pwd',
	].join('\n');
}

/** Status of a job: state line, tails of stdout.log / stderr.log, and the run dir's top-level files. */
export function jobStatusScript(runDir: string, outLines = 40, errLines = 20): string {
	return [
		`cd ${shq(runDir)} 2>/dev/null || { echo '${JOB_STATE_MARK}missing'; exit 0; }`,
		'if [ -f .qoka-job-exit ]; then',
		`  echo "${JOB_STATE_MARK}done $(cat .qoka-job-exit)"`,
		'elif [ -f .qoka-job-pid ] && kill -0 "$(cat .qoka-job-pid)" 2>/dev/null; then',
		`  echo '${JOB_STATE_MARK}running'`,
		// The job shell is gone but processes of the run (they all carry its QOKA_RUN_ID) are still
		// alive: it is still working, not lost. Needs /proc (Linux, WSL, the VM); skipped elsewhere.
		'elif [ -s .qoka-job-rid ] && [ -d /proc/self ] && grep -qsa "QOKA_RUN_ID=$(cat .qoka-job-rid)" /proc/[0-9]*/environ; then',
		`  echo '${JOB_STATE_MARK}running'`,
		'else',
		`  echo '${JOB_STATE_MARK}lost'`,
		'fi',
		'echo "QOKA_JOB_START=$(cat .qoka-job-start 2>/dev/null)"',
		'echo "QOKA_JOB_NOW=$(date +%s)"',
		`echo '${JOB_OUT_MARK}'`,
		`tail -n ${outLines} stdout.log 2>/dev/null`,
		`echo '${JOB_ERR_MARK}'`,
		`tail -n ${errLines} stderr.log 2>/dev/null`,
		`echo '${JOB_FILES_MARK}'`,
		"ls -1p 2>/dev/null | grep -v '/$' | grep -v '^\\.qoka-job'",
		'exit 0',
	].join('\n');
}

/**
 * Stop a job: every process carrying its QOKA_RUN_ID (the whole tree, also inside the bubblewrap
 * sandbox) plus the job shell, TERM then KILL; then record exit 143. `guard` supplies qoka_kill_rid.
 */
export function jobStopScript(runDir: string, guard: string): string {
	return [
		`cd ${shq(runDir)} 2>/dev/null || { echo QOKA_JOB_STOP=missing; exit 0; }`,
		'if [ -f .qoka-job-exit ]; then echo QOKA_JOB_STOP=already; exit 0; fi',
		guard,
		'QOKA_RID="$(cat .qoka-job-rid 2>/dev/null)"',
		'pid="$(cat .qoka-job-pid 2>/dev/null)"',
		'[ -n "$pid" ] && kill -TERM "$pid" 2>/dev/null',
		'[ -n "$QOKA_RID" ] && qoka_kill_rid TERM "$pid"',
		'sleep 5',
		'[ -n "$QOKA_RID" ] && qoka_kill_rid KILL "$pid"',
		'[ -n "$pid" ] && kill -KILL "$pid" 2>/dev/null',
		'printf "143\\n" > .qoka-job-exit',
		'echo QOKA_JOB_STOP=stopped',
	].join('\n');
}

/** Remove the job's state files from the run dir on the target (after the results are safe). */
export function jobCleanupScript(runDir: string): string {
	return `cd ${shq(runDir)} 2>/dev/null && rm -f ${JOB_STATE_FILES.join(' ')}; exit 0`;
}

export interface JobStatus {
	state: 'running' | 'done' | 'lost' | 'missing';
	exitCode: number | null;
	elapsedS?: number;
	stdoutTail: string;
	stderrTail: string;
	files: string[];
}

export function parseJobStatus(raw: string): JobStatus {
	const lines = raw.split('\n');
	const stateLine = lines.find(l => l.startsWith(JOB_STATE_MARK)) ?? `${JOB_STATE_MARK}missing`;
	const [stateWord, codeWord] = stateLine.slice(JOB_STATE_MARK.length).trim().split(/\s+/);
	const state = (['running', 'done', 'lost', 'missing'].includes(stateWord) ? stateWord : 'missing') as JobStatus['state'];
	const exitCode = state === 'done' && codeWord !== undefined && /^\d+$/.test(codeWord) ? Number(codeWord) : null;
	const num = (key: string) => {
		const l = lines.find(x => x.startsWith(key));
		const v = l ? Number(l.slice(key.length).trim()) : NaN;
		return Number.isFinite(v) && v > 0 ? v : undefined;
	};
	const start = num('QOKA_JOB_START=');
	const now = num('QOKA_JOB_NOW=');
	const between = (a: string, b?: string) => {
		const i = lines.indexOf(a);
		if (i < 0) { return [] as string[]; }
		const j = b ? lines.indexOf(b, i + 1) : -1;
		return lines.slice(i + 1, j < 0 ? undefined : j);
	};
	return {
		state,
		exitCode,
		elapsedS: start && now ? Math.max(0, now - start) : undefined,
		stdoutTail: between(JOB_OUT_MARK, JOB_ERR_MARK).join('\n').trim(),
		stderrTail: between(JOB_ERR_MARK, JOB_FILES_MARK).join('\n').trim(),
		files: between(JOB_FILES_MARK).map(s => s.trim()).filter(Boolean),
	};
}

export function humanDuration(s: number): string {
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	if (h > 0) { return `${h} h ${m} min`; }
	if (m > 0) { return `${m} min`; }
	return `${Math.round(s)} s`;
}

// ---- registry: kept in memory and, when a project is open, in <project>/.qoka/jobs/<id>.json so a job
// started before a Qoka window reload can still be checked.

const jobs = new Map<string, RunJob>();

function jobFile(wsRoot: string, id: string): string {
	return path.join(wsRoot, '.qoka', 'jobs', `${id}.json`);
}

export function saveJob(job: RunJob): void {
	jobs.set(job.id, job);
	if (job.wsRoot) {
		try {
			fs.mkdirSync(path.dirname(jobFile(job.wsRoot, job.id)), { recursive: true });
			fs.writeFileSync(jobFile(job.wsRoot, job.id), JSON.stringify(job, null, 1), 'utf8');
		} catch { /* best-effort: the in-memory copy still works */ }
	}
}

export function loadJob(id: string, wsRoot?: string): RunJob | undefined {
	if (!/^[A-Za-z0-9._-]+$/.test(id)) { return undefined; }
	const mem = jobs.get(id);
	if (mem) { return mem; }
	if (!wsRoot) { return undefined; }
	try {
		const j = JSON.parse(fs.readFileSync(jobFile(wsRoot, id), 'utf8')) as RunJob;
		jobs.set(id, j);
		return j;
	} catch { return undefined; }
}

export function listJobs(wsRoot?: string): RunJob[] {
	const all = new Map(jobs);
	if (wsRoot) {
		try {
			for (const f of fs.readdirSync(path.join(wsRoot, '.qoka', 'jobs'))) {
				if (!f.endsWith('.json')) { continue; }
				const id = f.slice(0, -5);
				if (!all.has(id)) { const j = loadJob(id, wsRoot); if (j) { all.set(id, j); } }
			}
		} catch { /* no jobs dir */ }
	}
	return [...all.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

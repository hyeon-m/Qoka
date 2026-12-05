/*---------------------------------------------------------------------------------------------
 *  Qoka - deciding whether a failed run on the built-in WSL run environment needs a WSL reset.
 *
 *  A reset (`wsl --shutdown` + start) is the only cure for a truly wedged WSL (service stuck,
 *  disk remounted read-only), but it also stops EVERYTHING running in WSL - including a long
 *  background run such as an SSAF-T stage. So a failure signal alone never resets: the
 *  environment is probed first, and a reset happens only when it really does not answer and no
 *  background run would be killed by it.
 *--------------------------------------------------------------------------------------------*/

import type { RunJob } from './runJobs';

/** Why a run looks like it might need a reset. */
export type FailureSignal = 'timeout' | 'memory' | 'connect' | 'degraded';

/** stderr phrases of a degraded WSL instance (what a `wsl --shutdown` fixes). Deliberately narrow
 *  so an ordinary code error never counts. "Cannot allocate memory" is NOT here: that is the
 *  program running out of memory, which a reset does not fix (see `memory`). */
const DEGRADED_PATTERNS = [
	'read-only file system',
	'input/output error',
	'bus error',
	'structure needs cleaning',
	'e_unexpected',
	'wsl/service',
	'the wsl service',
];

/** Classify a run's failure: a thrown error (connection / time limit) or its stderr. `undefined`
 *  means an ordinary result that has nothing to do with the run environment. */
export function failureSignal(err: unknown, stderr: string | undefined): FailureSignal | undefined {
	if (err !== undefined) {
		const msg = err instanceof Error ? err.message : String(err);
		return /^ssh command timed out/i.test(msg) ? 'timeout' : 'connect';
	}
	const s = (stderr || '').toLowerCase();
	if (DEGRADED_PATTERNS.some(p => s.includes(p))) { return 'degraded'; }
	if (s.includes('cannot allocate memory')) { return 'memory'; }
	return undefined;
}

export type RecoveryDecision = 'healthy' | 'blocked-by-jobs' | 'reset';

/** The decision after the probe: a run environment that answers and can write is fine whatever the
 *  signal was; one that does not answer is reset - unless background runs are still going there. */
export function decideRecovery(probeOk: boolean, activeJobs: number): RecoveryDecision {
	if (probeOk) { return 'healthy'; }
	return activeJobs > 0 ? 'blocked-by-jobs' : 'reset';
}

/** Background runs still going on the built-in environment: not finished and still inside their
 *  own time limit (an older record whose process died with a closed Qoka must not block a reset
 *  forever). */
export function activeBuiltInJobs(jobs: RunJob[], now = Date.now()): RunJob[] {
	return jobs.filter(j => {
		if (j.final || j.endpointKey !== 'built-in') { return false; }
		const started = Date.parse(j.startedAt);
		if (!Number.isFinite(started)) { return false; }
		return now < started + (j.limitS + 60) * 1000;
	});
}

/** Shell-quote for a POSIX single-quoted string. */
function sq(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

export const PROBE_OK = 'QOKA_PROBE_OK';

/** The probe: the home directory (the Ubuntu disk) takes a write, and each given folder (e.g. the
 *  project's /mnt/<drive> mount a run used) can be listed. Prints PROBE_OK only when all pass. */
export function probeScript(paths: string[]): string {
	const lines = [
		'd="$HOME/.qoka"; mkdir -p "$d" || exit 1',
		'f="$d/.probe.$$"; echo ok > "$f" && rm -f "$f" || exit 1',
		...paths.filter(Boolean).map(p => `ls ${sq(p)} >/dev/null || exit 1`),
		`echo ${PROBE_OK}`,
	];
	return lines.join('\n');
}

/** What the AI is told when the environment was NOT reset, by signal. */
export function healthyNote(signal: FailureSignal, timeoutS: number): string {
	switch (signal) {
		case 'timeout':
			return `The run hit its time limit (${timeoutS} s) and was stopped. The local run environment itself is fine (checked) and was NOT restarted. `
				+ 'For anything that may take longer, call run_code again with background: true and follow it with check_run - do not tell the user the environment broke.';
		case 'memory':
			return 'The program ran out of memory ("Cannot allocate memory"). The local run environment itself is fine (checked) and was NOT restarted - a restart would not help. '
				+ 'Tell the user plainly that the run needs more memory than is available: use less data or fewer parallel workers, or on Windows raise WSL\'s memory limit '
				+ '(memory= under [wsl2] in the .wslconfig file in their user folder, then restart WSL).';
		default:
			return 'The local run environment was checked after this error: it answers and can write files, so it was NOT restarted. Treat the error as coming from the run itself.';
	}
}

/** What the AI is told when a reset was needed but background runs would have been killed. */
export function blockedNote(jobs: RunJob[]): string {
	const ids = jobs.map(j => j.id).join(', ');
	return `The local run environment is not responding, but background run(s) ${ids} are still running there, so Qoka did NOT restart it automatically (a restart stops them). `
		+ 'Tell the user this and ask whether to restart it now. Only if they agree, call start_server with reset: true, then check the background runs with check_run.';
}

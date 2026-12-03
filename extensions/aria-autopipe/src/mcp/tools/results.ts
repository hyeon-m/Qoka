/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as os from 'os';
import * as path from 'path';
import { ToolDefinition, textResult, errorResult } from './types';
import { services } from '../../common/services';
// The in-app Autopipe Viewer is disabled: results are inspected in the Analysis tab
// under `results/<run>/` instead. Kept as a comment so the
// viewer can be re-enabled later without re-deriving the wiring.
// import { openViewerForDirectory } from '../../viewer/viewerPanel';
import { windowsToWsl, builtInLabel } from '../../common/dockerEnv';
import { resolveRunTarget } from '../../runtime/builtinServer';
import { workspaceFolderPath, humanSize } from '../../common/workspaceSync';
import {
	AUTO_DOWNLOAD_BYTES, sensitivePathReason, resolveRemotePath, localEquivalent, sameAsLocal, freeBytesAt,
	defaultLocalDir, planDownload, bytesNeeded, executeDownload, startDownloadJob, getDownloadJob, listDownloadJobs, describeJob,
} from '../../common/serverDownload';

function requireProfile() {
	const { config } = services();
	const profile = config.activeProfile();
	if (!profile) {
		throw new Error('No active SSH profile. Configure one via Qoka → Autopipe → SSH.');
	}
	return profile;
}

export const RESULT_TOOLS: ToolDefinition[] = [
	{
		name: 'download_results',
		description: "Download a file or folder of ANY size from the active run target (the SSH/GPU server or the built-in server) to the user's own computer. "
			+ "Use it when the user wants a server result on their PC - including for a step that runs locally, e.g. a CeLLMan annotation of a clustered h5ad made by a notebook on the server. "
			+ '`remote_path` may be absolute or relative to the server working folder (where notebooks and run_code start). '
			+ "Default destination: the open project's data/ folder (else the OS Downloads folder); pass local_dir to change it. "
			+ 'It first checks whether the PC can ALREADY open that path (a home folder shared with the server, or the built-in server\'s mounted project): then it copies nothing and returns the local path to use. '
			+ `SIZE GATE: above ${AUTO_DOWNLOAD_BYTES / (1024 * 1024)} MB it does NOT download on the first call - it returns the size, file count and the PC's free space. Tell the user these, ASK whether to download, and only if they agree call again with the SAME arguments and confirm_large: true. Never set confirm_large on a first call. `
			+ 'A confirmed large download runs in the BACKGROUND with a progress notification the user can cancel; the call returns at once with a job id. Do not poll in a loop: use check_download_results when the user asks, or before you use the downloaded file. '
			+ 'Credential paths (~/.ssh, keys, tokens) are refused.',
		inputSchema: {
			type: 'object',
			properties: {
				remote_path: { type: 'string', description: 'File or folder on the server; absolute, or relative to the server working folder.' },
				local_dir: { type: 'string', description: "Local folder to put it in (it keeps its own name inside). Default: the project's data/ folder." },
				confirm_large: { type: 'boolean', description: 'Set true ONLY after the user agreed to a large download this tool asked about.' },
			},
			required: ['remote_path'],
		},
		handler: async (args) => {
			try {
				const given = String(args.remote_path ?? '').trim();
				if (!given) {
					return errorResult('download_results: `remote_path` is required');
				}
				const { profile, isBuiltIn } = await resolveRunTarget();
				const remotePath = resolveRemotePath(profile, windowsToWsl(given));
				const blocked = sensitivePathReason(remotePath);
				if (blocked) {
					return errorResult(blocked);
				}
				const wsRoot = workspaceFolderPath();
				const localDir = args.local_dir ? path.resolve(wsRoot ?? os.homedir(), String(args.local_dir)) : defaultLocalDir(wsRoot);

				let plan;
				try {
					plan = await planDownload(profile, remotePath, localDir);
				} catch (e) {
					return errorResult((e as Error).message);
				}
				if (plan.files.length === 0) {
					return textResult(`${plan.remotePath} is an empty folder on the server; there is nothing to download.`);
				}
				const target = isBuiltIn ? builtInLabel() : `${profile.username}@${profile.host}`;

				// Already on this PC? Then hand back that path instead of copying.
				const same = localEquivalent(plan.remotePath);
				if (sameAsLocal(same, plan.totalBytes)) {
					return textResult([
						`No download needed: this computer can already open ${plan.remotePath} (${humanSize(plan.totalBytes)}) at:`,
						`  ${same}`,
						'(The server and this computer share that folder.) Use this local path directly, e.g. as the input of a local step such as a CeLLMan annotation.',
					].join('\n'));
				}
				if (sameAsLocal(plan.localTarget, plan.totalBytes)) {
					return textResult(`Already downloaded: ${plan.localTarget} holds the same ${humanSize(plan.totalBytes)} as ${plan.remotePath}. Nothing was copied.`);
				}

				const free = freeBytesAt(localDir);
				const need = bytesNeeded(plan);
				if (free !== undefined && free < need) {
					return errorResult(`Not enough free space on this computer: ${plan.remotePath} needs about ${humanSize(need)} in ${localDir} (including working room), but only ${humanSize(free)} is free. Tell the user; they can free space or pass another local_dir.`);
				}

				const large = plan.totalBytes > AUTO_DOWNLOAD_BYTES;
				if (large && args.confirm_large !== true) {
					const biggest = [...plan.files].sort((a, b) => b.sizeBytes - a.sizeBytes).slice(0, 5)
						.map(f => `  ${f.rel} (${humanSize(f.sizeBytes)})`);
					return textResult([
						`NOT downloaded yet - this is large: ${plan.remotePath} on ${target} is ${humanSize(plan.totalBytes)} in ${plan.files.length} file(s).`,
						...(plan.isDir ? ['Largest files:', ...biggest] : []),
						`It would go to: ${plan.localTarget}`,
						free !== undefined ? `Free space there: ${humanSize(free)}.` : '',
						'',
						'Tell the user the size and where it will go, say it runs in the background with a progress notification they can cancel, and ASK whether to download it.'
						+ ' Only if they agree, call download_results again with the SAME remote_path and local_dir plus confirm_large: true.',
					].filter(Boolean).join('\n'));
				}

				if (large) {
					const job = startDownloadJob(profile, plan);
					return textResult([
						`Started downloading ${plan.remotePath} (${humanSize(plan.totalBytes)}, ${plan.files.length} file(s)) from ${target} in the background - job ${job.id}.`,
						`It will be saved at ${plan.localTarget}. A progress notification is shown; the user can cancel it there.`,
						'Tell the user this. Do not wait or poll in a loop; call check_download_results with this job id when the user asks, or before using the file.',
					].join('\n'));
				}

				// Small: copy now and report.
				const res = await executeDownload(profile, plan, () => { /* no progress for small copies */ }, new AbortController().signal);
				if (res.failed.length) {
					return errorResult(`Download of ${plan.remotePath} failed for ${res.failed.length} file(s): ${res.failed.slice(0, 3).join('; ')}. Nothing incomplete was kept under the final name; offer to retry.`);
				}
				return textResult(`Downloaded ${plan.remotePath} (${humanSize(plan.totalBytes)}, ${plan.files.length} file(s)) from ${target} to ${plan.localTarget}.`);
			} catch (err) {
				return errorResult((err as Error).message);
			}
		},
	},
	{
		name: 'check_download_results',
		description: 'Report on background downloads started by download_results: running (with percent), done (with the local path), failed or cancelled. Pass job_id for one job, or nothing for all of this session. Call it when the user asks, or before using a downloaded file - not in a polling loop.',
		inputSchema: {
			type: 'object',
			properties: {
				job_id: { type: 'string', description: 'The job id download_results returned (e.g. dl-1). Omit to list every download of this session.' },
			},
		},
		handler: async (args) => {
			const id = args.job_id ? String(args.job_id) : '';
			if (id) {
				const job = getDownloadJob(id);
				return job ? textResult(describeJob(job)) : errorResult(`No download job '${id}' in this session (jobs do not survive a window reload).`);
			}
			const all = listDownloadJobs();
			return textResult(all.length ? all.map(describeJob).join('\n') : 'No downloads have been started in this session.');
		},
	},
	{
		name: 'show_results',
		description: "List the result files at a remote path and tell the user where to open them. There is NO in-app viewer: saved pipeline results live in the project's Analysis tab under `results/<run_name>/` (put there by save_results_to_project). This tool reports the files present so you can summarise them; then direct the user to open them from the Analysis tab file tree (results/<run_name>/). Never tell the user to open a browser, a 127.0.0.1 URL, or an in-app viewer panel. Pass a DIRECTORY path to list its files, or a single FILE path to report just that file.",
		inputSchema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Remote file or directory path whose result files should be listed.' },
				filter: { type: 'string', description: 'Optional filter: "image", "text", "genomics", "pdf", "hdf5".' },
				reference: { type: 'string', description: 'For BAM/BED/GFF/CRAM viewing: a FASTA filename in the same directory, or absolute path, or "none".' },
			},
			required: ['path'],
		},
		handler: async (args) => {
			try {
				const profile = requireProfile();
				const target = String(args.path ?? '');
				if (!target) {
					return errorResult('show_results: `path` is required');
				}
				const { ssh } = services();

				// Detect whether target is a directory or a file. `test -d`
				// is the simplest portable check.
				const probe = await ssh.run(profile, `test -d ${q(target)} && echo DIR || (test -f ${q(target)} && echo FILE || echo NONE)`);
				const kind = probe.stdout.trim().split('\n').pop() ?? 'NONE';

				if (kind === 'NONE') {
					return errorResult(`show_results: ${target} does not exist on the remote server.`);
				}

				if (kind === 'FILE') {
					// Viewer disabled: point the user to the file in the Analysis tab
					// instead of opening the in-app viewer.
					// const parent = target.replace(/\/[^/]+$/, '') || '/';
					// await openViewerForDirectory(parent, target);
					return textResult([
						`${path.basename(target)} is ready.`,
						`Open it from the Analysis tab under results/<run_name>/ (after the results are saved to the project with save_results_to_project).`,
					].join('\n'));
				}

				// Directory: viewer disabled. List the files so the AI can
				// summarise them, then direct the user to the Analysis tab.
				// await openViewerForDirectory(target);
				const { stdout } = await ssh.run(profile, `ls -1 -- ${q(target)}`);
				const entries = stdout.trim().split('\n').filter(Boolean);
				if (entries.length === 0) {
					return textResult(`${target} is empty.`);
				}

				const lines: string[] = [];
				lines.push(`Result files in ${target}:`);
				for (const name of entries) {
					lines.push(`  ${name}`);
				}
				lines.push('');
				lines.push('Tell the user these results open in the Analysis tab under results/<run_name>/ (save them there first with save_results_to_project if not done yet).');
				return textResult(lines.join('\n'));
			} catch (err) {
				return errorResult((err as Error).message);
			}
		},
	},
];

function q(s: string): string {
	if (/^[A-Za-z0-9_./@:+,=-]+$/.test(s)) {
		return s;
	}
	return `'${s.replace(/'/g, "'\\''")}'`;
}

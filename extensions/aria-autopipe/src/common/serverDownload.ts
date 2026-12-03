/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Server -> PC download of a file or folder of any size, for download_results.
 *
 * A notebook or run_code on a GPU server leaves its results on that server, but
 * some next steps read them on the user's own computer (the CeLLMan annotation
 * agent, for one, reads the clustered h5ad with local tools). run_code copies
 * outputs back only up to a small size, so this is the path for everything else:
 *
 *   - already local?   a path the PC can already open (a shared/NAS home, the
 *                      built-in server's /mnt mount) is reported, not copied;
 *   - size gate        above AUTO_DOWNLOAD_BYTES the caller must ask the user first;
 *   - disk space       refused up front when the PC does not have room;
 *   - streaming        one SSH login, base64 decoded straight to disk (flat memory),
 *                      size-checked, written as `.part` and renamed when complete;
 *   - many small files a folder with thousands of files (a .zarr store) is sent as
 *                      ONE tar stream and unpacked locally, not file by file;
 *   - background       a large download runs as a job with a cancellable progress
 *                      notification; check_download_results reports on it.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import * as vscode from 'vscode';
import { services } from './services';
import { SshProfile } from './types';
import { shellEscape } from './roCrate';
import { humanSize, listRemoteFilesWithSizes } from './workspaceSync';
import { getRunPathMapping } from './pathMapping';

/** At or below this total a download just runs; above it the user must have agreed. */
export const AUTO_DOWNLOAD_BYTES = 20 * 1024 * 1024;
/** A folder with more files than this goes as one tar stream (per-file exec is slow). */
const TAR_FILE_COUNT = 300;
/** Room kept free on the PC on top of the download itself. */
const DISK_MARGIN_BYTES = 512 * 1024 * 1024;

/** Paths that hold credentials. Downloading them is never what a results request means. */
const SENSITIVE_SEGMENTS = /(^|\/)(\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.azure|\.config\/gcloud)(\/|$)/;
const SENSITIVE_NAMES = /(^|\/)(id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|[^/]*\.pem|\.netrc|\.git-credentials|\.pgpass|\.env)$/;

export interface PlannedDownload {
	remotePath: string;
	isDir: boolean;
	/** Local folder the item is written into (the item keeps its own name inside it). */
	localDir: string;
	/** Local path of the downloaded file or folder. */
	localTarget: string;
	files: Array<{ remote: string; local: string; rel: string; sizeBytes: number }>;
	totalBytes: number;
	useTar: boolean;
}

export interface DownloadJob {
	id: string;
	plan: PlannedDownload;
	status: 'running' | 'done' | 'failed' | 'cancelled';
	doneBytes: number;
	startedAt: number;
	finishedAt?: number;
	error?: string;
	failedFiles: string[];
	ctrl: AbortController;
}

const jobs = new Map<string, DownloadJob>();
let jobCounter = 0;

export function getDownloadJob(id: string): DownloadJob | undefined { return jobs.get(id); }
export function listDownloadJobs(): DownloadJob[] { return [...jobs.values()]; }

/** Reject credential paths before anything is listed or copied. */
export function sensitivePathReason(remotePath: string): string | undefined {
	if (SENSITIVE_SEGMENTS.test(remotePath) || SENSITIVE_NAMES.test(remotePath)) {
		return `'${remotePath}' holds credentials (SSH keys, tokens or passwords), so it is not downloaded.`;
	}
	return undefined;
}

/** Resolve a path the user gave relative to the server's working folder (where notebooks and run_code start). */
export function resolveRemotePath(profile: SshProfile, given: string): string {
	const p = given.trim();
	if (p.startsWith('/') || p.startsWith('~')) { return p; }
	const base = (profile.repo_path || '').replace(/\/+$/, '');
	return base ? `${base}/${p.replace(/^\.\//, '')}` : p;
}

/**
 * Where the PC may already see this server path: the built-in server's mounts
 * (WSL /mnt/<drive>, Mac /mnt/mac) or the very same absolute path (a home folder
 * shared with the server over NFS/NAS). Undefined when there is no candidate.
 */
export function localEquivalent(remotePath: string): string | undefined {
	const m = getRunPathMapping();
	if (m.kind === 'wsl') {
		const w = /^\/mnt\/([a-z])(\/.*)?$/i.exec(remotePath);
		return w ? `${w[1].toUpperCase()}:${(w[2] || '\\').replace(/\//g, '\\')}` : undefined;
	}
	if (m.kind === 'vfkit') {
		return remotePath.startsWith('/mnt/mac/') ? remotePath.slice('/mnt/mac'.length) : undefined;
	}
	// SSH (or a Linux built-in server): only an identical absolute path can be the same file.
	return remotePath.startsWith('/') && process.platform !== 'win32' ? remotePath : undefined;
}

/** Total size of the regular files under a local path (a file is its own size). */
function localTreeBytes(p: string): number {
	const st = fs.statSync(p);
	if (st.isFile()) { return st.size; }
	let total = 0;
	for (const e of fs.readdirSync(p, { withFileTypes: true })) {
		const child = path.join(p, e.name);
		if (e.isDirectory()) { total += localTreeBytes(child); } else if (e.isFile()) { total += fs.statSync(child).size; }
	}
	return total;
}

/** True when `local` exists and holds exactly as many bytes as the server listing. */
export function sameAsLocal(local: string | undefined, remoteTotal: number): boolean {
	if (!local) { return false; }
	try { return fs.existsSync(local) && localTreeBytes(local) === remoteTotal; } catch { return false; }
}

/** Free bytes on the volume that will hold `dir` (its nearest existing ancestor). */
export function freeBytesAt(dir: string): number | undefined {
	let p = path.resolve(dir);
	while (!fs.existsSync(p)) {
		const up = path.dirname(p);
		if (up === p) { return undefined; }
		p = up;
	}
	try {
		const s = fs.statfsSync(p);
		return Number(s.bavail) * Number(s.bsize);
	} catch {
		return undefined;
	}
}

/** Default destination: the open project's data/ folder, else the OS Downloads folder. */
export function defaultLocalDir(wsRoot: string | undefined): string {
	return wsRoot ? path.join(wsRoot, 'data') : path.join(os.homedir(), 'Downloads');
}

/** List the remote item and decide how it will be copied. Throws if it does not exist. */
export async function planDownload(profile: SshProfile, remotePath: string, localDir: string): Promise<PlannedDownload> {
	const { ssh } = services();
	const clean = remotePath.replace(/\/+$/, '') || '/';
	const probe = await ssh.run(profile, `if [ -d '${shellEscape(clean)}' ]; then echo DIR; elif [ -f '${shellEscape(clean)}' ]; then echo FILE; else echo NONE; fi`);
	const kind = probe.stdout.trim().split('\n').pop() ?? 'NONE';
	if (kind === 'NONE') {
		throw new Error(`'${clean}' was not found on the server (or is not readable).`);
	}
	const isDir = kind === 'DIR';
	const name = clean.slice(clean.lastIndexOf('/') + 1) || 'download';
	const localTarget = path.join(localDir, name);
	const entries = await listRemoteFilesWithSizes(profile, clean);
	const files = entries.map(e => {
		const rel = isDir ? e.path.slice(clean.length + 1) : name;
		return { remote: e.path, rel, sizeBytes: e.sizeBytes, local: isDir ? path.join(localTarget, ...rel.split('/')) : localTarget };
	});
	const totalBytes = files.reduce((s, f) => s + f.sizeBytes, 0);
	return { remotePath: clean, isDir, localDir, localTarget, files, totalBytes, useTar: isDir && files.length > TAR_FILE_COUNT };
}

/** Bytes the PC needs free for this download (a tar is held once, then unpacked). */
export function bytesNeeded(plan: PlannedDownload): number {
	return (plan.useTar ? plan.totalBytes * 2 : plan.totalBytes) + DISK_MARGIN_BYTES;
}

function runTar(args: string[]): Promise<void> {
	return new Promise((resolve, reject) => {
		// Windows 10 1803+ ships tar.exe (bsdtar) in System32; macOS and Linux have tar.
		execFile(process.platform === 'win32' ? 'tar.exe' : 'tar', args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, _out, stderr) => {
			if (err) { reject(new Error(`unpacking failed: ${(stderr || err.message).toString().trim().slice(0, 500)}`)); } else { resolve(); }
		});
	});
}

/** Copy everything in the plan. Progress goes to `onBytes`; aborting `signal` stops it. */
export async function executeDownload(
	profile: SshProfile, plan: PlannedDownload, onBytes: (delta: number) => void, signal: AbortSignal,
): Promise<{ failed: string[] }> {
	const { ssh } = services();
	fs.mkdirSync(plan.localDir, { recursive: true });
	if (!plan.useTar) {
		const res = await ssh.downloadFilesBase64(
			profile,
			plan.files.map(f => ({ remote: f.remote, local: f.local, expectedBytes: f.sizeBytes })),
			{ onBytes, signal },
		);
		const byRemote = new Map(plan.files.map(f => [f.remote, f.rel]));
		return { failed: res.errors.map(e => `${byRemote.get(e.remote) ?? e.remote}: ${e.message}`) };
	}
	// One tar stream for a folder of many small files, unpacked next to where it lands.
	const parent = plan.remotePath.slice(0, plan.remotePath.lastIndexOf('/')) || '/';
	const name = plan.remotePath.slice(plan.remotePath.lastIndexOf('/') + 1);
	const tarPath = path.join(plan.localDir, `.${name}.qoka-download.tar`);
	try {
		const res = await ssh.downloadFilesBase64(
			profile,
			[{ remote: plan.remotePath, local: tarPath, command: `tar -C '${shellEscape(parent)}' -cf - '${shellEscape(name)}'` }],
			{ onBytes, signal },
		);
		if (res.errors.length) { return { failed: res.errors.map(e => `${name}: ${e.message}`) }; }
		await runTar(['-xf', tarPath, '-C', plan.localDir]);
		const got = localTreeBytes(plan.localTarget);
		if (got !== plan.totalBytes) {
			return { failed: [`${name}: the unpacked folder holds ${got} bytes, the server reports ${plan.totalBytes}`] };
		}
		return { failed: [] };
	} finally {
		try { fs.unlinkSync(tarPath); } catch { /* already gone */ }
	}
}

/**
 * Run a planned download as a background job with a cancellable progress
 * notification, so a multi-GB copy neither blocks the AI's tool call nor runs
 * invisibly. Returns the job at once.
 */
export function startDownloadJob(profile: SshProfile, plan: PlannedDownload): DownloadJob {
	const job: DownloadJob = {
		id: `dl-${++jobCounter}`, plan, status: 'running', doneBytes: 0, startedAt: Date.now(), failedFiles: [], ctrl: new AbortController(),
	};
	jobs.set(job.id, job);
	const name = path.basename(plan.localTarget);
	void vscode.window.withProgress(
		{ location: vscode.ProgressLocation.Notification, title: `Downloading ${name} from the server`, cancellable: true },
		async (progress, token) => {
			token.onCancellationRequested(() => job.ctrl.abort());
			let reportedPct = 0;
			const onBytes = (delta: number) => {
				job.doneBytes += delta;
				const pct = plan.totalBytes > 0 ? Math.min(99, Math.floor(job.doneBytes / plan.totalBytes * 100)) : 0;
				if (pct > reportedPct) {
					progress.report({ increment: pct - reportedPct, message: `${humanSize(job.doneBytes)} of ${humanSize(plan.totalBytes)} (${pct}%)` });
					reportedPct = pct;
				}
			};
			try {
				const res = await executeDownload(profile, plan, onBytes, job.ctrl.signal);
				job.failedFiles = res.failed;
				job.status = job.ctrl.signal.aborted ? 'cancelled' : res.failed.length ? 'failed' : 'done';
				if (job.status === 'failed') { job.error = res.failed.slice(0, 3).join('; '); }
			} catch (e) {
				job.status = job.ctrl.signal.aborted ? 'cancelled' : 'failed';
				job.error = (e as Error).message;
			}
			job.finishedAt = Date.now();
			if (job.status === 'done') {
				void vscode.window.showInformationMessage(`Downloaded ${name} (${humanSize(plan.totalBytes)}) to ${plan.localTarget}`, 'Show in folder').then(choice => {
					if (choice) { void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(plan.localTarget)); }
				});
			} else if (job.status === 'failed') {
				void vscode.window.showErrorMessage(`Download of ${name} failed: ${job.error ?? 'unknown error'}`);
			}
		},
	);
	return job;
}

/** One-paragraph status of a job, for the AI to relay. */
export function describeJob(job: DownloadJob): string {
	const p = job.plan;
	const secs = Math.round(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000);
	const what = `${p.remotePath} -> ${p.localTarget} (${humanSize(p.totalBytes)}, ${p.files.length} file(s))`;
	switch (job.status) {
		case 'running': {
			const pct = p.totalBytes > 0 ? Math.min(99, Math.floor(job.doneBytes / p.totalBytes * 100)) : 0;
			return `[${job.id}] RUNNING ${pct}% (${humanSize(job.doneBytes)} so far, ${secs}s): ${what}`;
		}
		case 'done':
			return `[${job.id}] DONE in ${secs}s: ${what}. The ${p.isDir ? 'folder' : 'file'} is now on the user's computer at ${p.localTarget}.`;
		case 'cancelled':
			return `[${job.id}] CANCELLED by the user after ${secs}s: ${what}. Partial files were removed.`;
		default:
			return `[${job.id}] FAILED after ${secs}s: ${what}. ${job.error ?? ''}${job.failedFiles.length > 3 ? ` (${job.failedFiles.length} files failed)` : ''} Nothing incomplete was kept under the final name.`;
	}
}

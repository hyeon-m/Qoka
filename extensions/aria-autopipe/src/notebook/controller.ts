/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';
import { KernelRestartedError, KernelSession, RelayEvent } from './kernelSession';
import { services } from '../common/services';

/**
 * The "Qoka Run Environment" notebook kernel. A native VSCode NotebookController
 * (NOT an MCP tool): opening a .ipynb and picking this kernel runs each cell in
 * the active run environment (WSL / vfkit / SSH) via KernelSession, streaming
 * outputs back into the cell. One kernel session per notebook document.
 */
export class NotebookKernel {
	private readonly controller: vscode.NotebookController;
	private readonly sessions = new Map<string, KernelSession>();
	/** Per-notebook serial queue: cells run one at a time, in click order. */
	private readonly queues = new Map<string, Promise<void>>();
	private order = 0;
	private lastTargetLabel = '';

	constructor(ctx: vscode.ExtensionContext, private readonly workspaceRoot: () => string | undefined) {
		this.controller = vscode.notebooks.createNotebookController('qoka-run-kernel', 'jupyter-notebook', 'Qoka Run Environment');
		this.controller.supportedLanguages = ['python'];
		this.controller.supportsExecutionOrder = true;
		this.controller.description = 'Runs cells in the active Qoka run environment (WSL / vfkit / SSH).';
		this.controller.executeHandler = (cells, notebook) => this.execute(cells, notebook);
		this.controller.interruptHandler = (notebook) => {
			const s = this.sessions.get(notebook.uri.toString());
			if (!s) { return; }
			// If a cell is running, interrupt it; if the kernel is still booting
			// (nothing to interrupt), drop the session to abort the startup.
			if (s.isReady) { s.interrupt(); } else { this.disposeSession(notebook.uri.toString()); }
		};
		ctx.subscriptions.push(this.controller);
		ctx.subscriptions.push(vscode.workspace.onDidCloseNotebookDocument(nb => this.disposeSession(nb.uri.toString())));

		// Show the CURRENTLY-active connection (WSL / vfkit / SSH) in the kernel label,
		// and keep it live: when the user switches the active connection in Settings,
		// update the label AND drop existing sessions so the next run boots on the new
		// target (a running session stays on the OLD one until it is disposed). Without
		// this the label looked stuck on "Local (WSL)" even after selecting an SSH host.
		const syncTarget = () => {
			const label = this.currentTargetLabel();
			if (label === this.lastTargetLabel) { return; }
			this.lastTargetLabel = label;
			this.controller.detail = label;
			for (const key of [...this.sessions.keys()]) { this.disposeSession(key); }
		};
		this.lastTargetLabel = this.currentTargetLabel();
		this.controller.detail = this.lastTargetLabel;
		ctx.subscriptions.push(services().config.onDidChange(() => syncTarget()));

		// Restart command (toolbar button + Command Palette): drop the session so the
		// next cell run boots a fresh kernel. The venv is cached, so it reconnects fast.
		ctx.subscriptions.push(vscode.commands.registerCommand('aria.autopipe.restartNotebookKernel', (arg?: unknown) => {
			const uri = (arg instanceof vscode.Uri) ? arg
				: (arg && typeof arg === 'object' && 'notebookEditor' in arg && (arg as { notebookEditor?: { notebookUri?: vscode.Uri } }).notebookEditor?.notebookUri)
					? (arg as { notebookEditor: { notebookUri: vscode.Uri } }).notebookEditor.notebookUri
					: vscode.window.activeNotebookEditor?.notebook.uri;
			if (!uri) { return; }
			this.disposeSession(uri.toString());
			void vscode.window.showInformationMessage('Qoka Run Environment kernel restarted - run a cell to reconnect.');
		}));
	}

	/** The label of the currently-active run connection, read cheaply from config
	 *  (no network probe) - mirrors KernelSession.targetLabel so the kernel dropdown
	 *  reflects what a run WOULD use right now (WSL / vfkit / SSH host). */
	private currentTargetLabel(): string {
		const { config } = services();
		if (config.isLocalVmActive()) {
			return process.platform === 'win32' ? 'Local (WSL)' : process.platform === 'darwin' ? 'Local (vfkit)' : 'Local (VM)';
		}
		const p = config.activeProfile();
		return p ? `SSH: ${p.host}` : 'No active connection';
	}

	private disposeSession(key: string): void {
		const s = this.sessions.get(key);
		if (s) { s.dispose(); this.sessions.delete(key); }
		// Drop the queue so pending cells don't keep running on the dead session.
		this.queues.delete(key);
	}

	private sessionFor(notebook: vscode.NotebookDocument): KernelSession {
		const key = notebook.uri.toString();
		let s = this.sessions.get(key);
		if (!s) {
			const root = this.workspaceRoot() || path.dirname(notebook.uri.fsPath);
			s = new KernelSession(root, notebook.uri.fsPath);
			s.onExit(err => { this.sessions.delete(key); if (err) { void vscode.window.showWarningMessage('Qoka kernel stopped: ' + err); } });
			this.sessions.set(key, s);
		}
		return s;
	}

	private async execute(cells: vscode.NotebookCell[], notebook: vscode.NotebookDocument): Promise<void> {
		const session = this.sessionFor(notebook);
		const key = notebook.uri.toString();
		// Chain every requested cell onto the notebook's serial queue so cells run
		// strictly one at a time (in click order) even across separate run clicks.
		// A queued cell stays pending - no spinner - until the cell ahead of it ends.
		// Run this batch (all cells from one run click) as ONE queue entry that STOPS at
		// the first failed cell - Jupyter "Run All" semantics. Cells after a failure are
		// left un-executed (no checkmark, no spinner), NOT run on the broken state.
		const prev = this.queues.get(key) ?? Promise.resolve();
		const batch = prev.then(async () => {
			for (const cell of cells) {
				const ok = await this.runCell(session, cell);
				if (!ok) { break; }
			}
		}).catch(() => { /* keep the chain alive */ });
		this.queues.set(key, batch);
		await batch;
	}

	private async runCell(session: KernelSession, cell: vscode.NotebookCell): Promise<boolean> {
		// The session may have been restarted/closed while this cell waited its turn.
		if (session.isDisposed) { return false; }

		// Create the cell execution only when it is THIS cell's turn, so the per-cell
		// spinner + timer appear as it actually starts (not while queued behind others).
		const exec = this.controller.createNotebookCellExecution(cell);
		exec.executionOrder = ++this.order;
		exec.start(Date.now());
		await exec.clearOutput();

		if (!session.isReady) {
			// Show a concise status: a heading + only the [qoka] MILESTONE lines (env
			// created, kernel launching, …) - NOT the raw conda/pip package-linking spam.
			// This keeps the cell clean but reveals WHERE a slow first run is (esp. over a
			// slow SSH link). On failure the error already carries a tail of the setup log.
			// On an SSH connection the kernel runs ON the remote server, which has no
			// mount of the user's local disk - so cells can only read data that already
			// lives on that server. Surface it here so it is visible in the notebook.
			const sshNote = this.currentTargetLabel().startsWith('SSH:')
				? 'Note: connected via SSH, so this notebook runs on the SSH server. Cells can only read data that exists ON the SSH server - a local path will not be found.\n'
				: '';
			const setupOut = new vscode.NotebookCellOutput([vscode.NotebookCellOutputItem.stdout(sshNote + 'Setting up the Qoka Run Environment (first run installs packages, this can take a few minutes)…\n')]);
			await exec.appendOutput(setupOut);
			const steps: string[] = [];
			const logSub = session.onSetupLog(chunk => {
				for (const line of chunk.split('\n')) {
					const t = line.trim();
					if (t.startsWith('[qoka]')) { steps.push(t.replace(/^\[qoka\]\s*/, '')); }
				}
				if (steps.length) {
					void exec.replaceOutputItems([vscode.NotebookCellOutputItem.stdout('Setting up the Qoka Run Environment…\n' + steps.slice(-8).join('\n'))], setupOut);
				}
			});
			try {
				await session.ensureStarted();
				this.controller.detail = session.targetLabel;
				await exec.clearOutput(); // drop the setup notice before the real output
			} catch (e) {
				if (e instanceof KernelRestartedError || session.isDisposed) {
					await exec.replaceOutputItems([vscode.NotebookCellOutputItem.stdout('Stopped: the kernel was restarted.\n')], setupOut);
					exec.end(false, Date.now());
					return false;
				}
				const err = e instanceof Error ? e : new Error(String(e));
				await exec.replaceOutputItems([vscode.NotebookCellOutputItem.error(err)], setupOut);
				exec.end(false, Date.now());
				return false;
			} finally {
				logSub.dispose();
			}
		}

		await session.syncClock();

		return await new Promise<boolean>((resolve) => {
			const id = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
			let stream: { out: vscode.NotebookCellOutput; name: 'stdout' | 'stderr'; text: string } | undefined;
			let done = false;
			let sub: vscode.Disposable | undefined;
			let exitSub: vscode.Disposable | undefined;
			const finish = (ok: boolean) => { if (done) { return; } done = true; sub?.dispose(); exitSub?.dispose(); exec.end(ok, Date.now()); resolve(ok); };

			// Serialize output edits so fast events can't interleave/reorder.
			let chain: Promise<void> = Promise.resolve();
			sub = session.onEvent((e: RelayEvent) => {
				if (e.id !== id) { return; }
				chain = chain.then(() => this.handleEvent(e, exec, () => stream, s => { stream = s; }, finish)).catch(() => { /* keep chain alive */ });
			});
			// Safety: if the kernel dies mid-cell, don't hang - and say so IN the cell, so a
			// killed kernel (e.g. out of memory) is not just a silent red X.
			exitSub = session.onExit(msg => {
				if (done) { return; }
				// A Restart/close disposes the session on purpose: just stop the cell.
				if (!msg && session.isDisposed) { finish(false); return; }
				const err = new Error(msg || 'Kernel stopped while this cell was running.');
				err.name = 'Kernel stopped';
				err.stack = err.message;
				chain = chain.then(() => exec.appendOutput(new vscode.NotebookCellOutput([vscode.NotebookCellOutputItem.error(err)])))
					.catch(() => { /* ignore */ }).then(() => finish(false));
			});
			session.execute(id, cell.document.getText());
		});
	}

	private async handleEvent(
		e: RelayEvent,
		exec: vscode.NotebookCellExecution,
		getStream: () => { out: vscode.NotebookCellOutput; name: 'stdout' | 'stderr'; text: string } | undefined,
		setStream: (s: { out: vscode.NotebookCellOutput; name: 'stdout' | 'stderr'; text: string } | undefined) => void,
		finish: (ok: boolean) => void,
	): Promise<void> {
		const cur = getStream();
		if (e.type === 'stream') {
			const name: 'stdout' | 'stderr' = e.name === 'stderr' ? 'stderr' : 'stdout';
			const text = String(e.text ?? '');
			if (cur && cur.name === name) {
				cur.text += text;
				const item = name === 'stderr' ? vscode.NotebookCellOutputItem.stderr(cur.text) : vscode.NotebookCellOutputItem.stdout(cur.text);
				await exec.replaceOutputItems([item], cur.out);
			} else {
				const item = name === 'stderr' ? vscode.NotebookCellOutputItem.stderr(text) : vscode.NotebookCellOutputItem.stdout(text);
				const out = new vscode.NotebookCellOutput([item]);
				setStream({ out, name, text });
				await exec.appendOutput(out);
			}
		} else if (e.type === 'display') {
			setStream(undefined);
			const data = (e.data ?? {}) as Record<string, unknown>;
			const items = Object.entries(data).map(([mime, val]) => outputItem(mime, val)).filter((x): x is vscode.NotebookCellOutputItem => !!x);
			if (items.length) { await exec.appendOutput(new vscode.NotebookCellOutput(items)); }
		} else if (e.type === 'error') {
			setStream(undefined);
			const err = new Error(String(e.evalue ?? ''));
			err.name = String(e.ename ?? 'Error');
			if (Array.isArray(e.traceback)) { err.stack = (e.traceback as string[]).join('\n'); }
			await exec.appendOutput(new vscode.NotebookCellOutput([vscode.NotebookCellOutputItem.error(err)]));
		} else if (e.type === 'reply') {
			finish(e.status === 'ok');
		}
	}
}

/** Map one Jupyter MIME bundle entry to a NotebookCellOutputItem. */
function outputItem(mime: string, value: unknown): vscode.NotebookCellOutputItem | undefined {
	try {
		if (mime.startsWith('image/') && mime !== 'image/svg+xml') {
			const b64 = typeof value === 'string' ? value : String(value);
			return new vscode.NotebookCellOutputItem(Buffer.from(b64, 'base64'), mime);
		}
		if (mime.includes('json')) {
			return vscode.NotebookCellOutputItem.json(value as unknown, mime);
		}
		const s = typeof value === 'string' ? value : Array.isArray(value) ? (value as string[]).join('') : JSON.stringify(value);
		return vscode.NotebookCellOutputItem.text(s, mime);
	} catch {
		return undefined;
	}
}

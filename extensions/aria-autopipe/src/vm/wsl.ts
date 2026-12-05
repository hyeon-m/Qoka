/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * WSL backend helpers for the Windows built-in Run environment.
 *
 * On Windows, Qoka's "built-in" run target is a WSL2 Ubuntu distro instead of a
 * QEMU VM. Because the whole autopipe stack only ever talks to an `SshProfile`
 * (short-lived ssh2 connections for exec + SFTP), we provision the distro with
 * `openssh-server` + `docker`, start sshd on a forwarded port, and hand the
 * VMManager a synthetic `SshProfile` pointing at `127.0.0.1:<port>`. WSL2's
 * localhost forwarding makes the distro's sshd reachable from Windows with no
 * resolver/REH machinery.
 *
 * All provisioning runs as root inside the distro (`wsl -u root`), so no sudo
 * password is needed, and every step is idempotent so it converges on repeated
 * launches (WSL shuts distros down when idle; each Qoka start re-establishes
 * sshd + dockerd).
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { join } from 'path';
import { existsSync } from 'fs';

const rawExecFileAsync = promisify(execFile);

/** Startup-timing diagnostics: every wsl.exe / cmd.exe call logs its args, duration and outcome. */
const execFileAsync = (async (file: string, args: readonly string[], opts: object) => {
	const t = Date.now();
	const what = `${file.split(/[\\/]/).pop()} ${args.join(' ').replace(/\s+/g, ' ').slice(0, 80)}`;
	try {
		const r = await rawExecFileAsync(file, args, opts);
		console.log(`[qoka-timing] exec ${what}: ok in ${Date.now() - t}ms`);
		return r;
	} catch (e) {
		const err = e as { code?: unknown; killed?: unknown; stderr?: unknown; stdout?: unknown };
		// wsl.exe writes its errors as UTF-16 (NULs between chars); strip them for the log.
		const detail = stripNuls(String(err.stderr || err.stdout || '')).replace(/\s+/g, ' ').trim().slice(0, 200);
		console.log(`[qoka-timing] exec ${what}: FAILED in ${Date.now() - t}ms (code ${String(err.code)}${err.killed ? ', killed by timeout' : ''})${detail ? `: ${detail}` : ''}`);
		throw e;
	}
}) as typeof rawExecFileAsync;

/** Longer than a normal exec: a first-run `apt-get install docker.io` pulls a
 *  lot and can take minutes on a slow connection. */
const PROVISION_TIMEOUT_MS = 600_000;

/** Absolute path to wsl.exe, resolved the same way vs/platform/remote/node/wsl.ts
 *  does (honouring the SysWOW64 redirection edge case). Falls back to the bare
 *  name so a PATH-resolved wsl.exe still works. */
export function wslExePath(): string {
	const systemRoot = process.env['SystemRoot'];
	if (systemRoot) {
		const is32on64 = Object.prototype.hasOwnProperty.call(process.env, 'PROCESSOR_ARCHITEW6432');
		return join(systemRoot, is32on64 ? 'Sysnative' : 'System32', 'wsl.exe');
	}
	return 'wsl.exe';
}

// wsl.exe prints its OWN output (--status, --list) as UTF-16LE. Forcing WSL_UTF8
// makes newer builds emit UTF-8; we still defensively strip NULs for older ones.
const WSL_ENV = { ...process.env, WSL_UTF8: '1' };

/** wsl.exe UTF-16 output read as a JS string carries interleaved U+0000s; drop
 *  them (and CRs) so line parsing works. A no-op once WSL_UTF8 gives clean UTF-8. */
function stripNuls(s: string): string {
	return s.split('\u0000').join('').split('\r').join('');
}

/** True when the WSL feature is present and responsive (`wsl --status` exits 0).
 *
 *  RETRIES: the very first `wsl` call after the app launches (especially right
 *  after the WSL-enabling reboot) often hits a still-cold lightweight VM and fails
 *  transiently - exactly why defaultUser retries. A single try here was misreading a
 *  cold-but-installed WSL as "not available", so startWsl bailed with "restart your
 *  PC" BEFORE reaching the Ubuntu/account steps (the account window never opened).
 *  So try a few times: any success returns at once (a healthy machine pays nothing);
 *  only a genuinely-absent WSL runs out the attempts and returns false. */
/** True iff wsl.exe output carries the "WSL is not installed - run wsl.exe --install"
 *  message. The `--install` flag and the `wslinstall` URL (https://aka.ms/wslinstall)
 *  are NOT localized, so they match on any Windows display language. This is a DEFINITIVE
 *  "engine absent" signal (not a cold/transient hiccup), so callers can stop retrying. */
function isWslNotInstalledText(...parts: unknown[]): boolean {
	const text = stripNuls(parts.map(v => (typeof v === 'string' ? v : '')).join(' ')).toLowerCase();
	return text.includes('wslinstall') || text.includes('--install');
}

/** When wslAvailable last answered TRUE. Launch asks twice within seconds (the launch
 *  decision, then startWsl); a recent "present" is reused for the second ask. A
 *  "not present" is never reused, so an absent engine is always re-checked. */
let wslAvailableAt = 0;
const WSL_AVAILABLE_REUSE_MS = 60_000;

export async function wslAvailable(): Promise<boolean> {
	if (Date.now() - wslAvailableAt < WSL_AVAILABLE_REUSE_MS) {
		console.log(`[qoka-timing] wsl --status skipped: reused a "present" result from ${Date.now() - wslAvailableAt}ms ago`);
		return true;
	}
	for (let attempt = 0; attempt < 6; attempt++) {
		try {
			const { stdout, stderr } = await execFileAsync(wslExePath(), ['--status'], { windowsHide: true, env: WSL_ENV, timeout: 15_000 });
			// When WSL is NOT installed, wsl.exe (the Store stub that ships with Windows)
			// prints a "not installed - run wsl.exe --install" message. Depending on the
			// build it EXITS 0 (falls here) OR non-zero (throws, handled below), so the exit
			// code alone is unreliable - check the message either way.
			if (isWslNotInstalledText(stdout, stderr)) {
				return false;
			}
			wslAvailableAt = Date.now();
			return true;
		} catch (e) {
			// wsl.exe usually reports "not installed" by writing that message to stderr AND
			// exiting non-zero (e.g. 50). That is DEFINITIVE, not a cold/transient failure,
			// so bail immediately instead of burning ~12s on retries - the sooner the launch
			// decides, the sooner the install prompt shows, before the sign-in flow reloads
			// the window and drops it.
			const err = e as { stdout?: unknown; stderr?: unknown; message?: unknown };
			if (isWslNotInstalledText(err?.stdout, err?.stderr, err?.message)) {
				return false;
			}
			/* genuinely cold/transient - retry below */
		}
		if (attempt < 5) { await new Promise(r => setTimeout(r, 2500)); }
	}
	return false;
}

/** Fully reset the WSL lightweight VM WITHOUT deleting anything. `wsl --shutdown`
 *  stops all distros' RUNNING state; it is NOT `--unregister`, so sandboxes,
 *  installed tools and files all survive. A degraded / read-only / stuck distro
 *  only clears by killing the VM this way (exactly what a manual `wsl --shutdown`
 *  does). Best-effort - the caller restarts the distro regardless. */
export async function wslShutdown(): Promise<void> {
	try {
		await execFileAsync(wslExePath(), ['--shutdown'], { windowsHide: true, env: WSL_ENV, timeout: 30_000 });
	} catch {
		/* best-effort */
	}
}

/** True when an error from a wsl.exe call is a WSL SERVICE/VM failure (the
 *  lightweight VM is wedged - `Wsl/Service/.../E_UNEXPECTED`, often after an idle
 *  timeout) rather than an ordinary "command exited non-zero". These clear with a
 *  `wsl --shutdown` reset (or, if persistent, a PC restart), NOT by installing a
 *  distro - so callers must NOT treat them as "Ubuntu is missing". */
export function isWslServiceError(e: unknown): boolean {
	// wsl.exe writes the failure to stderr (UTF-16 -> may carry NULs) and Node also
	// puts it on the rejected error's message; check both, plus a raw string.
	const err = e as { stderr?: unknown; stdout?: unknown; message?: unknown };
	const text = stripNuls([err?.message, err?.stderr, err?.stdout, typeof e === 'string' ? e : '']
		.map(v => (typeof v === 'string' ? v : '')).join(' ')).toLowerCase();
	return text.includes('e_unexpected')
		|| text.includes('wsl/service')
		|| text.includes('wsl/wsl_e_')
		|| text.includes('the wsl service')
		|| text.includes('element not found')      // Wsl/Service after VM teardown
		|| text.includes('operation timed out');    // service unresponsive
}

/** Installed distro names (excludes docker-desktop's helper distros). Rejects when
 *  the `wsl --list` call itself ERRORS - so a wedged WSL service surfaces as a
 *  failure the caller can reset, instead of an empty list that reads as "no distro
 *  installed" (which wrongly sent Qoka down the "install Ubuntu" path). */
export async function listDistrosStrict(): Promise<string[]> {
	let stdout: string;
	try {
		({ stdout } = await execFileAsync(wslExePath(), ['--list', '--quiet'], { windowsHide: true, env: WSL_ENV, timeout: 15_000 }));
	} catch (e) {
		// "No distributions installed" is an answer, not a failure: an empty list.
		if (noDistrosCode(e)) { return []; }
		throw e;
	}
	const lines = stripNuls(stdout).split('\n').map(l => l.trim()).filter(Boolean);
	// wsl.exe can print an error with exit code 0 (e.g. right after `wsl --shutdown`, while the
	// service restarts). Its text is localized, but its code (`Wsl/...`, `E_...`, `0x8...`) is
	// not - and no distro name has one. An error printed instead of the list must NOT read as
	// "Ubuntu is missing" (that sent Qoka into reinstalling an installed Ubuntu).
	if (lines.some(l => /\bWsl\//i.test(l) || /\bE_[A-Z_]{3,}\b/.test(l) || /\b0x8[0-9a-fA-F]{7}\b/.test(l))) {
		if (noDistrosCode(lines.join('\n'))) { return []; }
		throw new Error(`wsl --list returned an error instead of the distro list (Wsl/Service): ${lines.join(' ').slice(0, 300)}`);
	}
	return lines.filter(name => !/^docker-desktop/i.test(name));
}

/** True when wsl.exe's output/error is WSL's "no distributions installed" code (not localized). */
function noDistrosCode(e: unknown): boolean {
	const err = e as { stderr?: unknown; stdout?: unknown; message?: unknown };
	const text = stripNuls([err?.message, err?.stderr, err?.stdout, typeof e === 'string' ? e : '']
		.map(v => (typeof v === 'string' ? v : '')).join(' '));
	return /WSL_E_DEFAULT_DISTRO_NOT_FOUND|WSL_E_DISTRO_NOT_FOUND|ERROR_NO_DISTRIBUTIONS/i.test(text);
}

/**
 * Installed distro names read straight from WSL's own registration in the registry
 * (HKCU\...\Lxss\{id}: DistributionName, State, BasePath) - the same records
 * `wsl --list` reports, but without waiting for the WSL service (10s+ when it is cold).
 *
 * Stricter than `wsl --list`: a distro counts only when it is fully installed
 * (State = 1) AND its disk is actually there (BasePath\<VhdFileName|ext4.vhdx>, or a
 * WSL1 rootfs folder), so a registration whose files are gone is not reported.
 *
 * For a POSITIVE answer only: `undefined` (registry unreadable / unexpected format) and
 * an empty list both mean "not established" - the caller then asks `wsl --list`, which
 * stays the only source for "Ubuntu is missing, install it".
 */
export async function listDistrosFromRegistry(): Promise<string[] | undefined> {
	return (await registryDistros())?.map(d => d.name);
}

/** The installed distros from WSL's registration, each with its registration ID (the
 *  `{GUID}` key name). WSL creates a NEW ID every time a distro is registered, so the ID
 *  tells a reinstalled "Ubuntu" apart from the one that was there before. Same rules
 *  and `undefined` semantics as listDistrosFromRegistry. */
export async function registryDistros(timeoutMs = 5_000): Promise<{ name: string; id: string; defaultUid?: number; disk: boolean }[] | undefined> {
	if (process.platform !== 'win32') { return undefined; }
	try {
		const { stdout } = await rawExecFileAsync('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss', '/s'], { windowsHide: true, timeout: timeoutMs });
		const found: { name: string; id: string; defaultUid?: number; disk: boolean }[] = [];
		// One block per key: a "HKEY_..." header line, then "    Name    REG_TYPE    data".
		for (const block of stripNuls(stdout).split(/\n\s*\n/)) {
			const vals = new Map<string, string>();
			let id = '';
			for (const line of block.split('\n')) {
				const key = line.match(/^HKEY_\S*\\Lxss\\(\{[^}\\]+\})\s*$/i);
				if (key) { id = key[1].toLowerCase(); continue; }
				const m = line.match(/^\s+(\S+)\s+REG_\w+\s+(.*)$/);
				if (m) { vals.set(m[1], m[2].trim()); }
			}
			const name = vals.get('DistributionName');
			const base = vals.get('BasePath')?.replace(/^\\\\\?\\/, '');
			if (!id || !name || !base || Number(vals.get('State')) !== 1) { continue; }
			const disk = join(base, vals.get('VhdFileName') || 'ext4.vhdx');
			const present = existsSync(disk) || existsSync(join(base, 'rootfs'));
			console.log(`[qoka-timing] registry distro ${name} ${id}: State=${vals.get('State')} disk ${present ? 'present' : `MISSING (${disk})`}`);
			// DefaultUid (REG_DWORD, printed as 0x3e8): the login user an OLD-format distro's
			// launcher records at account creation. The new-format Ubuntu writes /etc/wsl.conf instead.
			const uid = vals.get('DefaultUid');
			const defaultUid = uid && /^0x[0-9a-f]+$/i.test(uid) ? parseInt(uid, 16) : undefined;
			// A fully-installed registration (State = 1) counts even when the disk check fails:
			// reg.exe prints the path in the console code page, so a user folder with non-ASCII
			// characters (e.g. a Korean name) can read as a path that "does not exist". `disk`
			// keeps the result for callers that must see the file itself (the install watcher).
			found.push({ name, id, defaultUid, disk: present });
		}
		return found.filter(d => !/^docker-desktop/i.test(d.name));
	} catch {
		return undefined;
	}
}

/** Lenient variant for probes/UI: returns [] on ANY error. Do NOT use it to decide
 *  whether Ubuntu needs installing (an errored list is not an empty list) - use
 *  listDistrosStrict + isWslServiceError for that. */
export async function listDistros(): Promise<string[]> {
	try {
		return await listDistrosStrict();
	} catch {
		return [];
	}
}

/** Pick the distro Qoka should run in. Qoka's built-in Run environment is
 *  Ubuntu-only, so we accept ONLY an Ubuntu-family distro (Ubuntu, Ubuntu-22.04,
 *  …) and ignore any other distro the user may have. Returns undefined when no
 *  Ubuntu is registered (needs `wsl --install -d Ubuntu`). */
export function pickDistro(distros: string[]): string | undefined {
	return distros.find(d => /^ubuntu/i.test(d));
}

/** The PowerShell that runs INSIDE the visible Ubuntu-install window (both the elevated
 *  first-run window and the post-reboot one). `wsl --install` shows its progress in that
 *  window, but its progress bar can sit at 0% long after Ubuntu is actually installed, and
 *  the process may not exit - users then waited an hour on a finished install. So the
 *  window watches WSL's own registration while wsl.exe runs:
 *   - Ubuntu registered as fully installed (State = 1) AND its disk file present, still so
 *     15 s later -> stop the stuck wsl.exe and close the window (exit 0).
 *   - wsl.exe ends by itself with Ubuntu installed -> close the window.
 *   - wsl.exe ends WITHOUT Ubuntu (an error, or "restart required" on a machine whose WSL
 *     engine was just enabled) -> keep the window open until Enter, so it can be read.
 *  One line, statements joined by "; ", and NO double quotes: Start-Process passes it on a
 *  command line, where double quotes would be stripped. */
const UBUNTU_INSTALL_WINDOW_PS = [
	String.raw`$Host.UI.RawUI.WindowTitle = 'Qoka - installing Ubuntu'`,
	String.raw`function Test-QokaUbuntu { $ok = $false; foreach ($k in @(Get-ChildItem -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss' -ErrorAction SilentlyContinue)) { $v = Get-ItemProperty -LiteralPath $k.PSPath -ErrorAction SilentlyContinue; if ($v -and ([string]$v.DistributionName) -match '^ubuntu' -and $v.State -eq 1 -and $v.BasePath) { $b = ([string]$v.BasePath) -replace '^\\\\\?\\', ''; $f = 'ext4.vhdx'; if ($v.VhdFileName) { $f = [string]$v.VhdFileName }; if ((Test-Path -LiteralPath (Join-Path $b $f)) -or (Test-Path -LiteralPath (Join-Path $b 'rootfs'))) { $ok = $true } } }; return $ok }`,
	String.raw`$p = Start-Process -FilePath wsl.exe -ArgumentList '--install','--web-download','-d','Ubuntu','--no-launch' -NoNewWindow -PassThru`,
	String.raw`$null = $p.Handle`,
	String.raw`$seen = $null`,
	String.raw`while (-not $p.HasExited) { Start-Sleep -Seconds 5; if (Test-QokaUbuntu) { if (-not $seen) { $seen = Get-Date } elseif (((Get-Date) - $seen).TotalSeconds -ge 15) { Write-Host ''; Write-Host 'Ubuntu is installed. This window will close and Qoka will continue the setup.'; Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 3; exit 0 } } else { $seen = $null } }`,
	String.raw`if (Test-QokaUbuntu) { exit 0 }`,
	String.raw`Write-Host ''`,
	String.raw`$null = Read-Host 'Press Enter to close this window'`,
].join('; ');

/** A PowerShell single-quoted string literal. */
function psQuote(s: string): string {
	return `'${s.replace(/'/g, "''")}'`;
}

/** `-ArgumentList` for a powershell.exe that runs UBUNTU_INSTALL_WINDOW_PS. */
function installWindowArgs(): string {
	return `'-NoProfile','-ExecutionPolicy','Bypass','-Command',${psQuote(UBUNTU_INSTALL_WINDOW_PS)}`;
}

/** Ubuntu is registered as fully installed with its disk present (registry only, cheap). */
async function ubuntuRegistered(): Promise<boolean> {
	return !!pickDistro((await registryDistros())?.filter(d => d.disk).map(d => d.name) ?? []);
}

/** True while a Windows process with this PID exists. */
function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as { code?: string }).code === 'EPERM';
	}
}

/** Close a window Qoka opened (the process and its children). Best-effort. */
export async function closeWindowProcess(pid: number): Promise<void> {
	try {
		await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15_000 });
	} catch {
		/* already gone */
	}
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Install the Ubuntu distro (download + register only, no first-run OOBE).
 *
 *  Used when the WSL ENGINE is present but no Ubuntu is registered - the state a
 *  fresh machine lands in AFTER the installer enabled the engine and the user
 *  rebooted (a WSL2 distro can't be registered until the VM platform feature is
 *  active, i.e. post-reboot). Installing a distro on an already-present engine is
 *  a per-user action that needs NO elevation, so Qoka can do it itself.
 *
 *  Runs in a VISIBLE window (UBUNTU_INSTALL_WINDOW_PS) so the user sees the download.
 *  Qoka opened that window itself (not elevated), so it also watches the registration
 *  and closes the window itself if it is still open well after Ubuntu is installed.
 *  `onProgress` gets an elapsed-time line every few seconds. */
export async function installUbuntuDistro(onProgress?: (message: string) => void): Promise<void> {
	const ps = `(Start-Process -FilePath powershell.exe -ArgumentList ${installWindowArgs()} -PassThru).Id`;
	const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true, timeout: 30_000 });
	const pid = parseInt(String(stdout).trim(), 10);
	if (!pid) { throw new Error('the Ubuntu install window could not be opened'); }
	const t0 = Date.now();
	let since = 0;
	for (;;) {
		await sleep(5000);
		const ok = await ubuntuRegistered();
		if (!pidAlive(pid)) {
			if (ok || await ubuntuRegistered()) { console.log(`[qoka-timing] Ubuntu install: window closed, Ubuntu registered after ${Date.now() - t0}ms`); return; }
			throw new Error('the Ubuntu install window closed before Ubuntu was installed');
		}
		if (ok) {
			if (!since) { since = Date.now(); }
			else if (Date.now() - since >= 45_000) {
				// The window closes itself 15 s after registration; still open means it is stuck.
				console.log(`[qoka-timing] Ubuntu install: registered but window still open; closing it after ${Date.now() - t0}ms`);
				await closeWindowProcess(pid);
				return;
			}
		} else {
			since = 0;
		}
		if (Date.now() - t0 > 30 * 60_000) {
			await closeWindowProcess(pid);
			throw new Error('Ubuntu did not finish installing within 30 minutes');
		}
		const min = Math.floor((Date.now() - t0) / 60_000);
		onProgress?.(`Installing Ubuntu for the built-in run environment (${min} min so far). The window shows the download and closes by itself when done…`);
	}
}

/** Enable the WSL ENGINE (+ Ubuntu) for the first time, FROM THE APP. Same command the
 *  old exe installer's finish-page item ran (`wsl --install --web-download -d Ubuntu
 *  --no-launch`), moved into the first-run prompt so a Store/MSIX build - which cannot run
 *  installer scripts - can still set WSL up. Enabling the WSL features needs ADMIN (UAC),
 *  so it runs in a self-elevated window (UBUNTU_INSTALL_WINDOW_PS), which closes itself
 *  once Ubuntu is registered and otherwise stays open for the user to read.
 *
 *  Qoka cannot close an elevated window, so it also watches the registration itself and
 *  returns once Ubuntu has been registered for 45 s, even if the window is somehow still
 *  open - the install is done, the user should not keep waiting on it. Rejects if the user
 *  declines UAC. */
export async function installWslEngine(): Promise<void> {
	const ps = `Start-Process -FilePath powershell.exe -ArgumentList ${installWindowArgs()} -Verb RunAs -Wait`;
	const run = execFileAsync(
		'powershell.exe',
		['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps],
		{ windowsHide: true, timeout: 60 * 60_000 },
	);
	run.catch(() => { /* handled by the race below; also covers a late rejection after the watch won */ });
	let done = false;
	const watch = (async () => {
		let since = 0;
		while (!done) {
			await sleep(5000);
			if (done) { return; }
			if (!await ubuntuRegistered()) { since = 0; continue; }
			if (!since) { since = Date.now(); }
			else if (Date.now() - since >= 45_000) {
				console.log('[qoka-timing] WSL install: Ubuntu registered; continuing without waiting for the install window');
				return;
			}
		}
	})();
	try {
		await Promise.race([run, watch]);
	} finally {
		done = true;
	}
}

/** The distro's default login user (set by Ubuntu's first-run account step).
 *  Returns 'root' when the OOBE account has not been created yet.
 *
 *  Retries: the very first `wsl` call after the app launches often hits a still
 *  cold distro (WSL hasn't spun the lightweight VM up yet) and fails; a few
 *  spaced retries let it come up instead of surfacing a scary start error. */
export async function defaultUser(distro: string): Promise<string> {
	let lastErr: unknown;
	for (let attempt = 0; attempt < 6; attempt++) {
		try {
			const { stdout } = await execFileAsync(
				wslExePath(), ['-d', distro, '--', 'sh', '-c', 'id -un'],
				{ windowsHide: true, env: WSL_ENV, timeout: 25_000 },
			);
			const user = stripNuls(stdout).trim();
			if (user) { return user; }
		} catch (e) {
			lastErr = e;
		}
		await new Promise(r => setTimeout(r, 2500));
	}
	throw lastErr instanceof Error ? lastErr : new Error('Could not read the WSL default user.');
}

/** One quick read of the distro's default user, WITHOUT defaultUser's retries: for
 *  polling while the user creates their account in the Ubuntu window, where a slow or
 *  failed read just means "ask again in a moment". `undefined` when it could not read. */
export async function defaultUserOnce(distro: string, timeoutMs = 20_000): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync(
			wslExePath(), ['-d', distro, '--', 'sh', '-c', 'id -un'],
			{ windowsHide: true, env: WSL_ENV, timeout: timeoutMs },
		);
		return stripNuls(stdout).trim() || undefined;
	} catch {
		return undefined;
	}
}

/** Run a script inside the distro as root (no sudo password needed).
 *
 *  The script is passed BASE64-ENCODED, not inline. A complex `bash -lc <script>`
 *  argument does not survive the Windows->wsl.exe->Linux hop: wsl.exe re-parses the
 *  Windows command line and strips/mangles the script's shell quoting, so things
 *  like `apt "$@"` lose their arguments (`apt-get "" -o …` -> "E: Invalid
 *  operation") and redirects break ("$1: ambiguous redirect") - which silently
 *  corrupts provisioning so nothing installs. base64 is pure [A-Za-z0-9+/=] with no
 *  shell metacharacters, so it passes through untouched; we decode it on the Linux
 *  side and pipe the exact original bytes into bash, which then sees correct quoting. */
export async function runAsRoot(distro: string, script: string, timeoutMs = PROVISION_TIMEOUT_MS): Promise<string> {
	const b64 = Buffer.from(script, 'utf8').toString('base64');
	const { stdout } = await execFileAsync(
		wslExePath(), ['-d', distro, '-u', 'root', '--', 'bash', '-lc', `echo ${b64} | base64 -d | bash`],
		{ windowsHide: true, env: WSL_ENV, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
	);
	return stripNuls(stdout);
}

/** Open an interactive WSL window so the user can complete the distro's first-run
 *  account creation. Returns the window's PID so Qoka can close it once the account
 *  exists (undefined if it could not tell). Best-effort; never throws. */
export async function launchDistroTerminal(distro: string): Promise<number | undefined> {
	try {
		const ps = `(Start-Process -FilePath wsl.exe -ArgumentList '-d',${psQuote(distro)} -PassThru).Id`;
		const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true, timeout: 20_000 });
		const pid = parseInt(String(stdout).trim(), 10);
		return pid > 0 ? pid : undefined;
	} catch {
		try {
			// Fallback: the old way (no PID, so the window is not closed automatically).
			await execFileAsync('cmd.exe', ['/c', 'start', '', 'wsl.exe', '-d', distro], { windowsHide: true, timeout: 10_000 });
		} catch { /* best-effort */ }
		return undefined;
	}
}

/** The Ubuntu account as it actually exists, read as root (so it does not depend on the
 *  distro's DEFAULT user, which the new-format Ubuntu only applies after a restart):
 *   - none    : no regular user (UID 1000-59999 with a login shell) yet
 *   - pending : the user exists but has no password yet (the account step is still going)
 *   - ready   : user + password set; `confDefault` is the [user] default in /etc/wsl.conf
 *  undefined when it could not be read (the caller simply asks again). */
export async function accountState(distro: string): Promise<{ state: 'none' | 'pending' | 'ready'; user?: string; uid?: number; confDefault?: string } | undefined> {
	const script = [
		`u=$(awk -F: '$3>=1000 && $3<60000 && $7 !~ /(nologin|false)$/ {print $1; exit}' /etc/passwd)`,
		`if [ -z "$u" ]; then echo QOKA_ACCT none; exit 0; fi`,
		`h=$(awk -F: -v u="$u" '$1==u {print $2}' /etc/shadow)`,
		`case "$h" in ''|'!'*|'*'*) echo "QOKA_ACCT pending $u"; exit 0;; esac`,
		`d=$(awk -F= '/^[[:space:]]*\\[/ {s=$0} s ~ /\\[user\\]/ && $1 ~ /^[[:space:]]*default[[:space:]]*$/ {gsub(/[[:space:]]/, "", $2); print $2; exit}' /etc/wsl.conf 2>/dev/null)`,
		`echo "QOKA_ACCT ready $u $(id -u "$u") \${d:--}"`,
	].join('\n');
	try {
		const out = await runAsRoot(distro, script, 20_000);
		const m = out.match(/QOKA_ACCT (none|pending|ready)(?: (\S+))?(?: (\d+))?(?: (\S+))?/);
		if (!m) { return undefined; }
		const state = m[1] as 'none' | 'pending' | 'ready';
		return { state, user: m[2], uid: m[3] ? Number(m[3]) : undefined, confDefault: m[4] && m[4] !== '-' ? m[4] : undefined };
	} catch {
		return undefined;
	}
}

/** Stop ONE distro (not the whole WSL VM) so it re-reads /etc/wsl.conf on its next start. */
export async function terminateDistro(distro: string): Promise<void> {
	try {
		await execFileAsync(wslExePath(), ['--terminate', distro], { windowsHide: true, env: WSL_ENV, timeout: 30_000 });
	} catch {
		/* best-effort */
	}
}

/** apt helpers shared by both provisioning scripts. */
function aptPrelude(): string[] {
	return [
		'set -e',
		'export DEBIAN_FRONTEND=noninteractive',
		'APT_UPDATED=0',
		// ALL apt output goes to a log FILE, never to our stdout. runAsRoot reads that
		// stdout over a WSL->Node pipe; dpkg's install-phase progress (a pty progress
		// bar) writes so much that the pipe breaks ("E: Write error - write (32:
		// Broken pipe)"), which kills apt mid-install so nothing gets installed and
		// sshd never appears. Writing to a file removes the pipe entirely (broken pipe
		// is then impossible), and -o Dpkg::Use-Pty=0 also drops the pty progress bar.
		// DPkg::Lock::Timeout: wait (up to 10 min) for another apt/dpkg to finish instead of
		// failing at once - the background Docker install can still be running when a
		// restart runs the core script, and the user may run apt themselves.
		'apt() { command apt-get "$@" -o Dpkg::Use-Pty=0 -o DPkg::Lock::Timeout=600 >>/tmp/qoka-provision.log 2>&1; }',
		'apt_update_once() { if [ "$APT_UPDATED" = 0 ]; then apt update -y || true; APT_UPDATED=1; fi; }',
		// `apt-get update` exits 0 even when it only PARTIALLY fetched - it just
		// warns. On a cold WSL boot that leaves e.g. `main` present but `universe`
		// missing, so `apt-get install docker.io` (universe) fails with "has no
		// installation candidate" while openssh-server (main) installed fine - which
		// is exactly the failure seen in the wild. Rather than trying to prove the
		// lists are complete (an installed package still reports a Candidate, so
		// probing one proves nothing), just refresh and retry the install itself.
		'apt_install() {',
		'  apt_update_once',
		'  for i in 1 2 3; do',
		'    if apt install -y "$@"; then return 0; fi',
		'    sleep 5',
		'    apt update -y || true',
		'  done',
		'  return 1',
		'}',
		// A previous install cut off mid-way (app closed, setup stopped) can leave dpkg
		// "interrupted", which makes every later apt call fail. Finish it first; a no-op
		// when nothing is pending.
		'dpkg --configure -a >>/tmp/qoka-provision.log 2>&1 || true',
	];
}

/**
 * CORE provisioning, one-shot and idempotent: everything the run environment needs to
 * ACCEPT CONNECTIONS and run code - openssh-server, Qoka's SSH public key for `user`, the
 * repo dir, curl, bubblewrap, uv, and host keys so sshd can start. Kept small so a fresh
 * Ubuntu is usable within a minute or two; Docker - by far the biggest download - is
 * installed afterwards in the background by dockerProvisionScript. On a set-up machine
 * every step is skipped and this takes a few seconds.
 *
 * It deliberately does NOT start any service or edit sshd_config's Port - the keeper
 * (see keeperScript) runs sshd in the foreground on a command-line `-p <port>`, so a
 * distro the user might also run their own sshd in is left untouched. Prints
 * QOKA_PROVISION_OK.
 */
export function provisionScript(user: string, pubKey: string, repoDir: string): string {
	// user is trusted (whoami); pubKey is our own ssh-keygen output (single line,
	// no quotes). Still keep the pubKey in single quotes.
	const u = user;
	return [
		...aptPrelude(),
		// Diagnostics only: if another apt/dpkg (e.g. Ubuntu's own first-boot automatic
		// update) is already running, the installs below wait for its lock - say so, so a
		// slow first setup can be traced to it from the timing log.
		'busy=$(pgrep -l -f "unattended-upgr|apt.systemd.daily|apt-get|dpkg" 2>/dev/null | awk \'{print $2}\' | sort -u | tr "\\n" " " || true)',
		'if [ -n "$busy" ]; then echo "QOKA_PROVISION_NOTE: apt/dpkg already running at start: $busy"; fi',
		// A freshly-installed WSL/Ubuntu often has a broken or empty /etc/resolv.conf,
		// so apt cannot resolve the Ubuntu mirrors and EVERY install fails ("Temporary
		// failure resolving archive.ubuntu.com") - the common cause of "local server
		// won't connect" after account creation. Only when DNS is actually broken
		// (bounded by a 3s check, so a working resolver costs nothing) drop in public
		// resolvers for this provisioning run. Best-effort: never abort under `set -e`.
		'if ! timeout 3 getent hosts archive.ubuntu.com >/dev/null 2>&1; then printf \'nameserver 1.1.1.1\\nnameserver 8.8.8.8\\n\' > /etc/resolv.conf 2>/dev/null || true; fi',
		// Decide by the REAL artifact the keeper execs - the sshd BINARY at its
		// absolute path - not `command -v sshd` (a Docker Desktop box injects a docker
		// CLI but that never puts an sshd on PATH) and not `-f /etc/ssh/sshd_config`
		// (a base image can ship the config without the openssh-server package).
		'if [ ! -x /usr/sbin/sshd ]; then apt_install openssh-server; fi',
		`install -d -m 700 -o '${u}' -g '${u}' '/home/${u}/.ssh'`,
		// ADD Qoka's key, never overwrite: a user who already used this Ubuntu may have
		// their own keys here (e.g. to SSH in from another machine).
		`touch '/home/${u}/.ssh/authorized_keys'`,
		`grep -qxF '${pubKey}' '/home/${u}/.ssh/authorized_keys' || printf '%s\\n' '${pubKey}' >> '/home/${u}/.ssh/authorized_keys'`,
		`chown '${u}':'${u}' '/home/${u}/.ssh/authorized_keys'`,
		`chmod 600 '/home/${u}/.ssh/authorized_keys'`,
		// mkdir + best-effort chown, NOT `install -d -o -g`: when repoDir is a
		// Windows mount (/mnt/<drive>/…, the built-in server's project workspace),
		// chown is unsupported on drvfs and would abort provisioning under `set -e`.
		// The dir is pre-created on the Windows side and is already user-owned via
		// the drvfs uid mapping, so a failed chown is harmless.
		`mkdir -p '${repoDir}'`,
		`chown '${u}':'${u}' '${repoDir}' 2>/dev/null || true`,
		// uv: the Python runtime + dependency manager qoka-run's run_code uses to
		// execute code (so `scanpy` etc. resolve automatically). Install it once,
		// system-wide to /usr/local/bin (on every user's PATH, so the SSH user finds
		// it). Best-effort (|| true): a uv install failure must NOT block the built-in
		// server, which autopipe uses without uv. UV_NO_MODIFY_PATH stops the
		// installer editing shell profiles (the dir is already on PATH).
		'if ! command -v curl >/dev/null 2>&1; then apt_install curl; fi',
		// bubblewrap (bwrap): the sandbox qoka-run's run_code wraps every execution in,
		// so code (and anything it installs) can only touch its per-project sandbox home
		// + run/data dirs, never the rest of WSL or Windows. Best-effort (|| true): a
		// bwrap install failure must NOT block the built-in server; run_code then falls
		// back to a visible unsandboxed warning until the next launch reprovisions.
		'if ! command -v bwrap >/dev/null 2>&1; then apt_install bubblewrap || true; fi',
		'if ! command -v uv >/dev/null 2>&1; then (curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh) >>/tmp/qoka-provision.log 2>&1 || true; fi',
		// Not fatal (run_code installs uv itself if missing), but say so in the output.
		'command -v uv >/dev/null 2>&1 || echo QOKA_PROVISION_WARN: uv not installed',
		// Host keys + run dir so the keeper's foreground sshd can start.
		'ssh-keygen -A',
		'mkdir -p /run/sshd',
		// Verify the one artifact the keeper CANNOT do without: the sshd binary. If it
		// is missing here the install silently failed (e.g. apt errored), so fail LOUD
		// with the apt log tail instead of printing QOKA_PROVISION_OK and letting the
		// keeper crash later with the opaque "VM exited before SSH came up".
		'if [ ! -x /usr/sbin/sshd ]; then echo "QOKA_PROVISION_ERR: openssh-server (sshd) not installed"; tail -n 40 /tmp/qoka-provision.log 2>/dev/null; exit 1; fi',
		'echo QOKA_PROVISION_OK',
	].join('\n');
}

/**
 * The long-lived "keeper" run inside the distro. WSL has no systemd on a stock
 * distro, so it tears the distro (and any backgrounded daemon) down once the
 * launching session exits. The built-in server therefore holds a session open:
 * bring dockerd up in the background, then exec sshd in the FOREGROUND (-D) on
 * our port. The wsl.exe child stays alive for as long as Qoka keeps it, holding
 * both the distro and sshd up; it is managed exactly like the QEMU process
 * (VMManager.proc) and torn down on stop(). Uses `-p <port>` instead of editing
 * sshd_config so a user's own sshd config in the same distro is never touched.
 */
/** The commands that bring the docker engine up (shared by the keeper and the Docker
 *  keeper). Only acts when docker is installed but not answering. */
function dockerStartLines(): string[] {
	return [
		// Bring the native docker engine up, self-healing the most common WSL
		// failure: after an unclean shutdown (WSL idle-stop / sleep / reboot) a
		// stale `docker0` bridge is left behind and dockerd crash-loops on boot
		// with "cannot create network (docker0): networks have same bridge name",
		// which systemd then rate-limits ("Start request repeated too quickly").
		// We only touch anything when docker is actually DOWN, and the keeper runs
		// as root (`wsl -u root`), so no sudo is involved. Skipped entirely when
		// docker is not installed yet, or already healthy (e.g. Docker Desktop).
		'if command -v docker >/dev/null 2>&1 && ! docker info >/dev/null 2>&1; then',
		'  systemctl reset-failed docker.service 2>/dev/null || true',
		'  ip link delete docker0 2>/dev/null || true',
		'  rm -f /var/lib/docker/network/files/local-kv.db 2>/dev/null || true',
		'  service docker start >/dev/null 2>&1 || (command -v dockerd >/dev/null 2>&1 && nohup dockerd >/tmp/qoka-dockerd.log 2>&1 &)',
		'  for _i in 1 2 3 4 5 6 7 8 9 10; do docker info >/dev/null 2>&1 && break; sleep 1; done',
		'fi',
	];
}

/**
 * DOCKER provisioning, run in the background AFTER the run environment is ready (only
 * pipelines need Docker; run_code does not). Installs the engine when no docker CLI
 * works, and adds the user to the docker group (applies to new SSH sessions, and Qoka
 * opens a fresh one per command). Does not start the engine - see dockerKeeperScript.
 * Prints QOKA_DOCKER_OK when a docker CLI is present afterwards.
 */
export function dockerProvisionScript(user: string): string {
	return [
		...aptPrelude(),
		// Install the native docker engine only when NO docker CLI works, leaving a
		// Docker Desktop WSL integration untouched. `docker.io` installs on a clean
		// Ubuntu; if it FAILS (e.g. a distro that already carries docker-ce /
		// containerd.io remnants, where apt refuses docker.io with "pkgProblemResolver
		// generated breaks"), fall back to the docker-ce packages. Pure safety net: the
		// `||` runs the fallback ONLY when docker.io failed, so the clean-Ubuntu path is
		// byte-for-byte unchanged.
		'if ! command -v docker >/dev/null 2>&1; then apt_install docker.io || apt_install docker-ce docker-ce-cli containerd.io; fi',
		// docker-in-WSL2 needs the legacy iptables backend on some kernels.
		'update-alternatives --set iptables /usr/sbin/iptables-legacy >/dev/null 2>&1 || true',
		`usermod -aG docker '${user}' 2>/dev/null || true`,
		'command -v docker >/dev/null 2>&1 && echo QOKA_DOCKER_OK',
	].join('\n');
}

/**
 * Starts the docker engine when Docker was installed AFTER the keeper came up (the
 * keeper only starts it at launch), then stays in the foreground so the engine lives in
 * a held-open session like everything the keeper starts. A managed child, killed on stop.
 */
export function dockerKeeperScript(): string {
	return [...dockerStartLines(), 'exec tail -f /dev/null'].join('\n');
}

export function keeperScript(port: number): string {
	return [
		'mkdir -p /run/sshd',
		...dockerStartLines(),
		// Foreground sshd keeps the distro alive; -e logs to stderr (captured).
		`exec /usr/sbin/sshd -D -e -p ${port}`,
	].join('\n');
}

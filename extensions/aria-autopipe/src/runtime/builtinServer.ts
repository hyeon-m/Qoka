/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { services } from '../common/services';
import { SshProfile } from '../common/types';
import { SshResult, RunOptions } from '../ssh/sshService';

/**
 * Thin accessor for the Qoka built-in server (the WSL distro on Windows, or the
 * QEMU/vfkit VM on Mac/Linux) as a SHARED runtime. VMManager owns the built-in
 * server's lifecycle; any MCP - autopipe or qoka-run - reaches it through here
 * instead of reassembling `config.activeProfile() + ssh.run` itself.
 *
 * The built-in server is a single-owner resource (one distro/VM, one sshd, one
 * dockerd), so this NEVER starts a second one: `ensureBuiltinServer` just calls
 * the idempotent `VMManager.start()` and returns the endpoint VMManager
 * registered. run_code always targets the built-in server (not the active SSH
 * profile), because its whole value is a local, always-available scratch runtime.
 */

/** Boot the built-in server if it isn't up (idempotent) and return its live SSH
 *  endpoint. Throws if it never becomes ready. */
export async function ensureBuiltinServer(): Promise<SshProfile> {
	const { vm, config } = services();
	await vm.start();
	const ep = config.localVmProfile();
	if (!ep) {
		throw new Error('The built-in server did not become ready.');
	}
	return ep;
}

/** Recent SUCCESSFUL probes, keyed by endpoint. Every probe is a full SSH
 *  auth, and a single run_code already opens several connections in seconds
 *  (mkdir + write + run + ls + one per copied file). Re-authenticating again
 *  right before the run pushed some servers over their connection/auth limits,
 *  which surfaces as "All configured authentication methods failed" mid-run.
 *  Only successes are cached, so a real outage is never masked. */
const probeCache = new Map<string, number>();
const PROBE_TTL_MS = 15_000;

/** The most recent probe result WITHOUT opening a connection. Lets a status
 *  reporter (get_workspace_info) say what it knows for free instead of paying
 *  another SSH login. `undefined` means "not checked recently". */
export function lastKnownReachable(profile: SshProfile): boolean | undefined {
	const key = `${profile.username}@${profile.host}:${profile.port}`;
	const lastOk = probeCache.get(key);
	return lastOk !== undefined && Date.now() - lastOk < PROBE_TTL_MS ? true : undefined;
}

/** True when the endpoint actually answers over SSH right now. A cheap live
 *  probe (short timeout) used both before running code and by the Connections
 *  view's green/red indicator. Reuses a successful probe for PROBE_TTL_MS. */
export async function isReachable(profile: SshProfile, timeoutMs = 4000): Promise<boolean> {
	const key = `${profile.username}@${profile.host}:${profile.port}`;
	const lastOk = probeCache.get(key);
	if (lastOk !== undefined && Date.now() - lastOk < PROBE_TTL_MS) {
		return true;
	}
	const { ssh } = services();
	const ok = await ssh.canConnect(profile, timeoutMs);
	if (ok) {
		probeCache.set(key, Date.now());
	} else {
		probeCache.delete(key);
	}
	return ok;
}

/** Restart the built-in server (stop then start) and return its fresh endpoint.
 *  Used to self-heal a registered-but-refusing endpoint (e.g. a WSL keeper /
 *  sshd that WSL tore down when the distro went idle). */
export async function restartBuiltinServer(): Promise<SshProfile> {
	const { vm } = services();
	await vm.stop();
	await vm.start();
	return ensureBuiltinServer();
}

/** Convenience: ensure the built-in server is up, then run one command on it. */
export async function builtinExec(command: string, opts?: RunOptions): Promise<SshResult> {
	const { ssh } = services();
	const ep = await ensureBuiltinServer();
	return ssh.run(ep, command, opts);
}

/**
 * The run target for run_code, honoring the ACTIVE connection chosen in the
 * Settings tab: the built-in server when it is the active target, otherwise
 * the active SSH profile. `isBuiltIn` lets the caller decide whether the local
 * /mnt mount is available (built-in on Windows/WSL) or results must be
 * SFTP-copied back (a remote SSH host). Throws when nothing is selected.
 */
/** The macOS (vfkit) and Linux (QEMU) built-in VMs keep their OWN clock, and it falls
 *  behind whenever the host sleeps - nothing in the guest resyncs it. A guest clock
 *  that lags the host breaks things that compare times across the shared project
 *  folder: meson stops a source build with "Clock skew detected" (the host-written
 *  files look like they come from the future), make rebuilds endlessly, TLS can
 *  reject certificates. So set the guest clock from the host before work starts.
 *  The guest user has passwordless sudo (cloud-init). Throttled to once a minute;
 *  best effort - a failure never blocks the run. WSL shares the Windows clock, so
 *  Windows is skipped. */
const CLOCK_SYNC_INTERVAL_MS = 60_000;
let lastClockSync = 0;
export async function syncBuiltinClock(profile: SshProfile): Promise<void> {
	if (process.platform === 'win32') { return; }
	if (Date.now() - lastClockSync < CLOCK_SYNC_INTERVAL_MS) { return; }
	lastClockSync = Date.now();
	try {
		const { ssh } = services();
		const epoch = (Date.now() / 1000).toFixed(3);
		await ssh.run(profile, `sudo -n date -u -s @${epoch} >/dev/null 2>&1 || true`, { timeoutMs: 10000 });
	} catch { /* best effort */ }
}

export async function resolveRunTarget(): Promise<{ profile: SshProfile; isBuiltIn: boolean }> {
	const { config } = services();
	if (config.isLocalVmActive()) {
		let ep = await ensureBuiltinServer();
		// Verify it actually ANSWERS before handing it out. A registered endpoint
		// can still refuse connections - e.g. the WSL keeper/sshd died when the
		// distro went idle, or a vfkit guest powered down. Restart once to self-heal
		// rather than failing the run with a confusing "connection refused".
		if (!await isReachable(ep)) {
			ep = await restartBuiltinServer();
			if (!await isReachable(ep)) {
				throw new Error('The built-in server is not reachable (it was restarted but still refused the connection). Open the Settings tab to check its status.');
			}
		}
		await syncBuiltinClock(ep);
		return { profile: ep, isBuiltIn: true };
	}
	const profile = config.activeProfile();
	if (!profile) {
		throw new Error('No active connection. Open the Settings tab and select the built-in server or an SSH server.');
	}
	// Deliberately NO probe for a user's own SSH host. Probing costs a full extra
	// login, and a run already opens several in a row - servers that rate-limit
	// rapid logins then refuse them mid-run ("All configured authentication
	// methods failed") even though the credentials are fine. The run itself
	// reports a connection problem clearly enough, so the probe bought nothing.
	// The built-in server above is localhost and self-heals, so it keeps its probe.
	return { profile, isBuiltIn: false };
}

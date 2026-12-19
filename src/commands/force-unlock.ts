import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import { loadConfiguration } from '../config/loader.js';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import { forceUnlockStateLocation } from '../state/backend.js';
import { currentWorkspace, localStateLocation } from '../state/local-backend.js';
import { isLocalStateLocation } from '../state/legacy-paths.js';

export async function forceUnlockCommand(args: readonly string[] = []): Promise<number> {
  try {
    const options = parseOptions(args);
    if (!options.lockId) throw new Error('Usage: terraform-ts force-unlock [-force] LOCK_ID');
    const root = resolve(process.cwd());
    const configuration = await loadConfiguration(root);
    if (configuration.diagnostics.length > 0) {
      for (const diagnostic of configuration.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    const location = localStateLocation(root, configuration, await currentWorkspace(root));
    if (isLocalStateLocation(location)) {
      throw new Error('Local state locks cannot be force-unlocked by another process.');
    }
    if (location.pg) throw new Error('PostgreSQL state locks are released by their owning database session.');
    if (location.s3 && !location.s3.useLockfile && !location.s3.dynamodbTable) {
      throw new Error('S3 state locking is not enabled with use_lockfile or dynamodb_table.');
    }
    if (location.http && !location.http.unlockAddress) {
      throw new Error('The HTTP backend does not configure an unlock_address.');
    }
    if (!options.force) await confirmUnlock(options.lockId, location.filename);
    await forceUnlockStateLocation(location, options.lockId);
    process.stdout.write(`State lock ${JSON.stringify(options.lockId)} was removed.\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Error unlocking state: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function parseOptions(args: readonly string[]): { readonly lockId?: string; readonly force: boolean } {
  let force = false;
  let lockId: string | undefined;
  for (const argument of args) {
    if (argument === '-force') {
      force = true;
    } else if (argument.startsWith('-')) {
      throw new Error(`Unknown force-unlock option ${JSON.stringify(argument)}.`);
    } else if (lockId === undefined) {
      lockId = argument;
    } else {
      throw new Error('Usage: terraform-ts force-unlock [-force] LOCK_ID');
    }
  }
  return { ...(lockId ? { lockId } : {}), force };
}

async function confirmUnlock(lockId: string, stateLocation: string): Promise<void> {
  if (!process.stdin.isTTY) throw new Error('Force unlocking needs confirmation. Re-run with -force to confirm the unlock.');
  process.stdout.write(`Force-unlock state ${stateLocation} with lock ID ${JSON.stringify(lockId)}? Type yes to continue: `);
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  let answer: string;
  try {
    answer = await terminal.question('');
  } finally {
    terminal.close();
  }
  if (!['yes', 'y'].includes(answer.trim().toLowerCase())) throw new Error('Force unlock was declined.');
}

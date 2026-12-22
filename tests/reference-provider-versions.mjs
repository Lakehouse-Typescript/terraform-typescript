import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function referenceProviderVersion(name) {
  const directory = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  if (!directory) throw new Error('TERRAFORM_TEST_PROVIDER_DIR is required');
  const lock = readFileSync(join(directory, '.terraform.lock.hcl'), 'utf8');
  const prefix = `"registry.terraform.io/hashicorp/${name}" {`;
  const block = lock.split(/^provider /m).find((part) => part.startsWith(prefix));
  const version = block?.match(/^\s*version\s*=\s*"(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)"/m)?.[1];
  if (!version) throw new Error(`The provider lockfile has no version for hashicorp/${name}`);
  return version;
}

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Expression } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import { parseHcl } from '../hcl/parser.js';
import { normalizeProviderLockConstraints } from '../providers/lock-format.js';
import { installedPackageMatchesLock, versionSatisfies } from '../providers/registry.js';
import {
  findInstalledProvider, normalizeProviderSource, type LockedProviderSelection, type ProviderRequirement,
} from '../providers/schema.js';

const filename = './.terraform.lock.hcl';

export async function readStackProviderLocks(directory: string): Promise<{
  readonly selections: ReadonlyMap<string, LockedProviderSelection>;
  readonly diagnostics: readonly Diagnostic[];
  readonly source: string;
}> {
  const source = await readFile(join(directory, '.terraform.lock.hcl'), 'utf8');
  const parsed = parseHcl(source, filename);
  const diagnostics: Diagnostic[] = [...parsed.diagnostics];
  const selections = new Map<string, LockedProviderSelection>();
  if (diagnostics.length) return { selections, diagnostics, source };
  for (const item of parsed.body.items) {
    if (item.kind === 'attribute') {
      diagnostics.push({ severity: 'error', summary: 'Unsupported argument',
        detail: 'An argument named ' + JSON.stringify(item.name) + ' is not expected here.', range: item.range });
      continue;
    }
    if (item.type !== 'provider') {
      diagnostics.push({ severity: 'error', summary: 'Unsupported block type',
        detail: 'Blocks of type ' + JSON.stringify(item.type) + ' are not expected here.', range: item.range });
      continue;
    }
    const address = item.labels[0];
    if (item.labels.length !== 1 || !address) {
      diagnostics.push({ severity: 'error', summary: 'Missing source_addr for provider',
        detail: 'All provider blocks must have 1 labels (source_addr).', range: item.range });
      continue;
    }
    let normalized: string;
    try { normalized = normalizeProviderSource(address).toLowerCase(); } catch {
      diagnostics.push({ severity: 'error', summary: 'Invalid provider source address',
        detail: 'The provider source address ' + JSON.stringify(address) + ' is invalid.', range: item.range });
      continue;
    }
    if (normalized !== address) {
      diagnostics.push({ severity: 'error', summary: 'Non-normalized provider source address',
        detail: 'The provider source address for this provider lock must be written as ' + JSON.stringify(normalized)
          + ', the fully-qualified and normalized form.', range: item.range });
      continue;
    }
    if (normalized.startsWith('terraform.io/builtin/')) {
      diagnostics.push({ severity: 'error', summary: 'Invalid provider source address',
        detail: 'Cannot lock a version for built-in provider ' + normalized
          + ". Built-in providers are bundled inside Terraform itself, so you can't select a version for them independently.", range: item.range });
      continue;
    }
    if (selections.has(normalized)) {
      diagnostics.push({ severity: 'error', summary: 'Duplicate provider lock',
        detail: 'This lockfile already declared a lock for provider ' + normalized + '.', range: item.range });
      continue;
    }
    const attributes = new Map<string, Expression>();
    for (const entry of item.body.items) {
      if (entry.kind !== 'attribute') {
        diagnostics.push({ severity: 'error', summary: 'Unsupported block type',
          detail: 'Blocks of type ' + JSON.stringify(entry.type) + ' are not expected here.', range: entry.range });
      } else if (!['version', 'constraints', 'hashes'].includes(entry.name)) {
        diagnostics.push({ severity: 'error', summary: 'Unsupported argument',
          detail: 'An argument named ' + JSON.stringify(entry.name) + ' is not expected here.', range: entry.range });
      } else attributes.set(entry.name, entry.value);
    }
    const versionExpression = attributes.get('version');
    if (!versionExpression) {
      diagnostics.push({ severity: 'error', summary: 'Missing required argument',
        detail: 'The argument "version" is required, but no definition was found.', range: item.range });
      continue;
    }
    const version = staticString(versionExpression);
    if (!version || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(version)) {
      diagnostics.push({ severity: 'error', summary: 'Invalid provider version number',
        detail: 'The selected version number for ' + normalized + ' is invalid: '
          + (version?.startsWith('v') ? 'a "v" prefix should not be used.' : 'invalid specification; required format is three positive integers separated by periods.'),
        range: versionExpression.range });
      continue;
    }
    const constraintsExpression = attributes.get('constraints');
    const constraints = constraintsExpression ? staticString(constraintsExpression) : undefined;
    if (constraintsExpression) {
      try {
        if (constraints === undefined) throw new Error('A static string is required.');
        normalizeProviderLockConstraints(constraints);
      } catch {
        diagnostics.push({ severity: 'error', summary: 'Invalid provider version constraints',
          detail: 'The recorded version constraints for provider ' + normalized + ' are invalid.', range: constraintsExpression.range });
      }
    }
    const hashesExpression = attributes.get('hashes');
    const hashes: string[] = [];
    if (hashesExpression) {
      if (hashesExpression.kind !== 'tuple') {
        diagnostics.push({ severity: 'error', summary: 'Invalid provider hash string',
          detail: 'The provider hashes must be a list of strings.', range: hashesExpression.range });
      } else for (const entry of hashesExpression.items) {
        const hash = staticString(entry);
        if (!hash || !/^[a-z][a-z0-9]*:[^\s]+$/u.test(hash)) {
          diagnostics.push({ severity: 'error', summary: 'Invalid provider hash string',
            detail: 'Cannot interpret ' + JSON.stringify(hash ?? '') + ' as a provider hash: hash string must start with a scheme keyword followed by a colon.',
            range: entry.range });
        } else hashes.push(hash);
      }
    }
    selections.set(normalized, { source: normalized, version, ...(constraints ? { constraints } : {}), hashes });
  }
  return { selections, diagnostics, source };
}

export async function validateStackProviderLocks(
  directory: string, requirements: readonly ProviderRequirement[], selections: ReadonlyMap<string, LockedProviderSelection>,
): Promise<readonly Diagnostic[]> {
  const diagnostics: Diagnostic[] = [];
  for (const requirement of requirements) {
    if (requirement.source.startsWith('terraform.io/builtin/')) continue;
    const selection = selections.get(requirement.source);
    if (!selection) {
      diagnostics.push({ severity: 'error', summary: 'Provider missing from lockfile',
        detail: 'Provider ' + JSON.stringify(requirement.source) + ' is not in the lockfile. This provider must be in the lockfile to be used in the configuration. Please run `terraform stacks providers-lock` to update the lockfile and run this operation again with an updated configuration.' });
    } else if (requirement.constraints) {
      try {
        if (!versionSatisfies(selection.version, requirement.constraints)) diagnostics.push({
          severity: 'error', summary: "Provider version doesn't match the lockfile",
          detail: 'Provider ' + JSON.stringify(requirement.source) + ' is locked at version ' + selection.version
            + " in the dependency lockfile, but the configuration's version constraints (" + requirement.constraints
            + ') do not allow that version. Please run `terraform stacks providers-lock` to update the lockfile.',
        });
      } catch {
        diagnostics.push({ severity: 'error', summary: 'Invalid provider version constraints',
          detail: 'The version constraints for provider ' + requirement.source + ' are invalid.' });
      }
    }
  }
  if (diagnostics.length) return diagnostics;
  for (const selection of selections.values()) {
    const installed = await findInstalledProvider(directory, selection.source, selection.version);
    const problem = !installed
      ? 'plugin cache directory does not contain ' + selection.source + ' v' + selection.version
      : !await installedPackageMatchesLock(installed, selection)
        ? 'cached package for ' + selection.source + ' v' + selection.version + ' does not match any of the locked checksums'
        : undefined;
    if (problem) diagnostics.push({ severity: 'error', summary: 'Failed to validate stack configuration',
      detail: 'Error returned by Terraform API: rpc error: code = InvalidArgument desc = provider dependencies are inconsistent: ' + problem + '.' });
  }
  return diagnostics;
}

function staticString(expression: Expression): string | undefined {
  if (expression.kind === 'group') return staticString(expression.expression);
  return expression.kind === 'literal' && expression.literalType === 'string' ? String(expression.value) : undefined;
}

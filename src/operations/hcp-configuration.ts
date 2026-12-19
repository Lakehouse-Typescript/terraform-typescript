import { lstat, mkdtemp, readFile, readdir, readlink, realpath, rm } from 'node:fs/promises';
import { openAsBlob } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import ignore from 'ignore';
import { create as createTar } from 'tar';

export function hcpConfigurationRoot(directory: string, workingDirectory: string): string {
  const parts = workingDirectory.replace(/\\/gu, '/').split('/').filter((part) => part && part !== '.');
  if (isAbsolute(workingDirectory) || /^[A-Za-z]:/u.test(workingDirectory) || parts.includes('..')) {
    throw new Error('The HCP Terraform working directory must be a relative path.');
  }
  let root = resolve(directory);
  for (const part of [...parts].reverse()) {
    if (basename(root) !== part) throw new Error('The local directory does not match the HCP Terraform working directory.');
    root = dirname(root);
  }
  return root;
}

export async function withHcpConfigurationArchive<T>(rootDirectory: string, use: (archive: Blob) => Promise<T>): Promise<T> {
  const root = await realpath(rootDirectory);
  let customRules = '';
  try {
    customRules = await readFile(join(root, '.terraformignore'), 'utf8');
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const rules = configurationIgnoreRules(customRules);
  const paths: string[] = ['.'];
  async function visit(directory: string): Promise<void> {
    const names = (await readdir(join(root, directory))).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    for (const name of names) {
      const path = directory ? directory + '/' + name : name;
      const absolute = join(root, ...path.split('/'));
      const stat = await lstat(absolute);
      const candidate = path + (stat.isDirectory() ? '/' : '');
      let excluded = false;
      let matched = -1;
      for (const [index, rule] of rules.entries()) {
        if (rule.matcher.ignores(candidate)) { excluded = !rule.negated; matched = index; }
      }
      if (excluded) {
        if (stat.isDirectory() && rules.slice(matched + 1).some((rule) => rule.negated)) await visit(path);
        continue;
      }
      if (stat.isSymbolicLink()) {
        const link = await readlink(absolute);
        if (isAbsolute(link) || /^[A-Za-z]:/u.test(link)) throw new Error('Cannot upload an absolute symbolic link: ' + path);
        const target = await realpath(absolute);
        const destination = relative(root, target);
        if (destination === '..' || destination.startsWith('..' + sep) || isAbsolute(destination)) {
          throw new Error('Cannot upload a symbolic link outside the configuration directory: ' + path);
        }
      } else if (!stat.isFile() && !stat.isDirectory()) {
        throw new Error('Cannot upload this file type: ' + path);
      }
      paths.push('./' + path);
      if (stat.isDirectory()) await visit(path);
    }
  }
  await visit('');
  const temporary = await mkdtemp(join(tmpdir(), 'terraform-configuration-'));
  try {
    const archive = join(temporary, 'configuration.tar.gz');
    await createTar({ cwd: root, file: archive, gzip: true, portable: true, follow: false, noDirRecurse: true, strict: true }, paths);
    return await use(await openAsBlob(archive, { type: 'application/octet-stream' }));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

function configurationIgnoreRules(source: string) {
  const patterns = ['**/.terraform/*', '!**/.terraform/modules/', '!**/.terraform/modules/**', '.git/'];
  for (const line of source.split(/\r?\n/u)) {
    const pattern = line.trim();
    if (pattern && !pattern.startsWith('#')) patterns.push(pattern);
  }
  return patterns.map((pattern) => {
    const negated = pattern.startsWith('!');
    let value = negated ? pattern.slice(1) : pattern;
    if (!value) throw new Error('Invalid .terraformignore pattern.');
    if (!value.startsWith('/') && value.replace(/\/$/u, '').includes('/') && !value.startsWith('**/')) value = '**/' + value;
    return { negated, matcher: ignore().add(value) };
  });
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

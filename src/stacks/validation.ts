import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { validateInstalledProviderConfiguration } from '../commands/provider-validation.js';
import { readStackProviderRequirements } from '../commands/stacks-lock.js';
import { loadConfiguration, type ConfigurationLoadResult } from '../config/loader.js';
import { staticBoolean, validateVariableDeclarations } from '../config/validation.js';
import type { Block, Expression, TraversalExpression, TraversalStep } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import { isHclIdentifier } from '../hcl/lexer.js';
import { referencesInBody, referencesInExpression } from '../hcl/references.js';
import { bundleModuleCalls, bundleModuleInputs, type ModuleNode } from '../modules/installer.js';
import { evaluateExpression, EvaluationError } from '../runtime/evaluator.js';
import { convertValueToType, parseTypeConstraint } from '../runtime/type-constraints.js';
import {
  dynamicType, objectValue, stringType, unknownValue,
  type TerraformType, type TerraformValue,
} from '../runtime/value.js';
import { TERRAFORM_CORE_VERSION } from '../version.js';
import {
  readStackSourceBundle, resolveInstalledStackSource, stackBundleDirectory, StackBundleError, type StackSourceBundle,
} from './bundle.js';
import { readStackConfiguration, removedStackAddress, stackAttribute, staticStackString } from './config.js';
import { readStackProviderLocks, validateStackProviderLocks } from './lock-validation.js';
import { stackProviders, validateStackProviderBindings } from './provider-bindings.js';
import { validateStackProviderConfigurations } from './provider-config.js';

interface StackVariable {
  readonly type: TerraformType;
  readonly required: boolean;
}

interface StackInterface {
  readonly variables: Map<string, StackVariable>;
  readonly outputs: Map<string, TerraformType>;
}

interface ValidationResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly sources: ReadonlyMap<string, string>;
}

const componentBlocks: Readonly<Record<string, {
  labels: number; attributes: readonly string[]; required?: readonly string[]; nested?: readonly string[];
}>> = {
  component: { labels: 1, attributes: ['source', 'version', 'inputs', 'providers', 'for_each', 'depends_on'], required: ['source'] },
  stack: { labels: 1, attributes: ['source', 'version', 'inputs'], required: ['source'] },
  variable: { labels: 1, attributes: ['type', 'default', 'description', 'sensitive', 'ephemeral', 'nullable'], required: ['type'], nested: ['validation'] },
  output: { labels: 1, attributes: ['type', 'value', 'description', 'sensitive', 'ephemeral'], required: ['type', 'value'] },
  provider: { labels: 2, attributes: ['for_each'], nested: ['config'] },
  locals: { labels: 0, attributes: [] },
  required_providers: { labels: 0, attributes: [] },
  removed: { labels: 0, attributes: ['source', 'version', 'from', 'providers', 'for_each'], required: ['source', 'from'] },
};

export async function validateStackConfiguration(directory: string): Promise<ValidationResult> {
  const root = resolve(directory);
  const diagnostics: Diagnostic[] = [];
  const sources = new Map<string, string>();
  await validateVersionFile(root, diagnostics);
  let bundle: StackSourceBundle;
  try {
    bundle = await readStackSourceBundle(root);
  } catch (error) {
    const folder = stackBundleDirectory(root);
    const missingDirectory = !(await stat(folder).catch(() => undefined))?.isDirectory();
    diagnostics.push({ severity: 'error', summary: 'Failed to open source bundle', detail: missingDirectory
      ? 'Failed to open source bundle: cannot open bundle root directory "' + folder + '": open ' + folder
        + ': no such file or directory. You may need to run terraform stacks init.'
      : 'Failed to open source bundle: ' + errorMessage(error) + '. You may need to run terraform stacks init.' });
    return { diagnostics, sources };
  }
  const lockfile = join(root, '.terraform.lock.hcl');
  if (!(await stat(lockfile).catch(() => undefined))?.isFile()) {
    diagnostics.push({ severity: 'error', summary: 'Failed to read file',
      detail: 'The configuration file "./.terraform.lock.hcl" could not be read.' });
    return { diagnostics, sources };
  }
  const locks = await readStackProviderLocks(root);
  sources.set('./.terraform.lock.hcl', locks.source);
  diagnostics.push(...locks.diagnostics);
  if (locks.diagnostics.some((diagnostic) => diagnostic.severity === 'error')) return { diagnostics, sources };
  const visiting = new Set<string>();
  const validated = new Map<string, StackInterface>();
  await validateDirectory(root, true);
  return { diagnostics, sources };

  async function validateDirectory(path: string, isRoot: boolean): Promise<StackInterface> {
    const empty: StackInterface = { variables: new Map(), outputs: new Map() };
    if (visiting.has(path)) {
      diagnostics.push({ severity: 'error', summary: 'Self-dependent items in configuration',
        detail: 'A stack source refers to itself.' });
      return empty;
    }
    const cached = validated.get(path);
    if (cached) return cached;
    visiting.add(path);
    try {
      const config = await readStackConfiguration(path);
      for (const [name, source] of config.sources) sources.set(name, source);
      diagnostics.push(...config.diagnostics);
      if (isRoot && !config.componentFiles) diagnostics.push({ severity: 'error',
        summary: 'Missing .tfcomponent.hcl or .tfcomponent.json files',
        detail: 'No .tfcomponent.hcl or .tfcomponent.json files were found in the configuration directory. At least one must exist.' });
      if (isRoot && !config.deploymentFiles) diagnostics.push({ severity: 'error',
        summary: 'Missing .tfdeploy.hcl or .tfdeploy.json files',
        detail: 'No .tfdeploy.hcl or .tfdeploy.json files were found in the configuration directory. At least one must exist.' });
      if (isRoot && (!config.componentFiles || !config.deploymentFiles)
        || config.diagnostics.some((diagnostic) => diagnostic.severity === 'error')) return empty;
      const blocks = config.blocks.filter((block) => /\.tfcomponent\.(?:hcl|json)$/.test(block.range.filename));
      const variables = new Map<string, StackVariable>();
      const outputs = new Map<string, TerraformType>();
      const declarations = new Map<string, Block>();
      const locals = new Map<string, Expression>();
      const interfaces = new Map<string, StackInterface>();
      const structuralStart = diagnostics.length;
      validateStructure(blocks, declarations, locals, variables, outputs, diagnostics);
      for (const diagnostic of validateVariableDeclarations(blocks, { allowReservedNames: true })) {
        if (diagnostic.summary === 'Invalid variable type constraint' && diagnostics.some((existing) =>
          existing.summary === 'Invalid type specification' && existing.range?.filename === diagnostic.range?.filename
          && existing.range?.start.offset === diagnostic.range?.start.offset)) continue;
        const stackDiagnostic = diagnostic.summary === 'Invalid default value for variable'
          ? { ...diagnostic, summary: 'Invalid default value for input variable',
            detail: "The default value does not conform to the variable's type constraint: " + diagnostic.detail }
          : diagnostic;
        if (!diagnostics.some((existing) => existing.summary === stackDiagnostic.summary
          && existing.range?.filename === diagnostic.range?.filename && existing.range?.start.offset === diagnostic.range?.start.offset)) {
          diagnostics.push(stackDiagnostic);
        }
      }
      const result = { variables, outputs };
      if (diagnostics.slice(structuralStart).some((diagnostic) => diagnostic.severity === 'error')) return result;
      const requirements = await readStackProviderRequirements(path);
      diagnostics.push(...requirements.diagnostics);
      const providers = stackProviders(blocks, requirements.requirements, diagnostics);
      if (diagnostics.slice(structuralStart).some((diagnostic) => diagnostic.severity === 'error')) return result;
      if (isRoot) {
        const lockDiagnostics = await validateStackProviderLocks(root, requirements.requirements, locks.selections);
        diagnostics.push(...lockDiagnostics);
        if (lockDiagnostics.length) return result;
      }

      for (const block of blocks) {
        if (block.type !== 'component' && block.type !== 'stack' && block.type !== 'removed') continue;
        const name = block.labels[0] ?? '';
        const source = staticStackString(stackAttribute(block, 'source')?.value);
        const version = staticStackString(stackAttribute(block, 'version')?.value);
        if (source === undefined) continue;
        try {
          const kind = block.type === 'stack' || block.type === 'removed' && removedStackAddress(block)?.kind === 'stack'
            ? 'component' : 'module';
          const installed = await resolveInstalledStackSource(source, kind, version, path, root, bundle);
          if (kind === 'component') {
            const nested = await validateDirectory(installed.directory, false);
            if (block.type === 'stack') interfaces.set('stack.' + name, nested);
          } else {
            const module = await loadStackModule(installed.directory, source, installed.version, new Map(), new Set(), '');
            if (!module.configuration.files.length) throw new StackBundleError({
              severity: 'error', summary: "Can't load module for component",
              detail: 'The source location ' + source + ' does not contain a Terraform module.',
              range: stackAttribute(block, 'source')!.range,
            });
            const moduleInterface = interfaceForModule(module.configuration);
            if (block.type === 'component' || block.type === 'removed') {
              if (block.type === 'component') {
                interfaces.set('component.' + name, moduleInterface);
              }
              validateStackProviderBindings(block, module, providers, diagnostics);
            }
            const inlineProviders = module.configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
              .filter((item): item is Block => item.kind === 'block' && item.type === 'provider');
            for (const provider of inlineProviders) diagnostics.push({
              severity: 'error', summary: 'Inline provider configuration not allowed',
              detail: 'A module used as a stack component must have all of its provider configurations passed from the stack configuration, using the "providers" argument within the component configuration block.',
              range: provider.range,
            });
            if (!inlineProviders.length && !module.configuration.diagnostics.some((diagnostic) => diagnostic.severity === 'error')) {
              const tree = { root: module, configurations: moduleConfigurations(module) };
              const checked = await validateInstalledProviderConfiguration(module.configuration, root, {
                moduleTree: tree, includeSource: true, skipImplicitProviderConfigurations: true,
              });
              diagnostics.push(...checked.diagnostics);
              for (const [filename, text] of checked.sources) sources.set(filename, text);
            }
          }
        } catch (error) {
          diagnostics.push(error instanceof StackBundleError ? error.diagnostic : {
            severity: 'error', summary: 'Failed to load component configuration', detail: errorMessage(error), range: block.range,
          });
        }
      }

      const invalidReferences = validateReferences(blocks, declarations, locals, diagnostics);
      validateDependsOn(blocks, declarations, diagnostics);
      const scope = stackScope(variables, locals, interfaces, path, diagnostics);
      await validateStackProviderConfigurations(providers.values(), scope, root, diagnostics);
      validateDependencyCycles(blocks, locals, diagnostics);
      for (const block of blocks) {
        if (block.type === 'component' || block.type === 'stack') {
          const target = interfaces.get(block.type + '.' + (block.labels[0] ?? ''));
          if (target && !invalidReferences.has(block)) validateInputs(block, target.variables, scope, path, diagnostics);
        } else if (block.type === 'output') {
          const type = outputs.get(block.labels[0] ?? '');
          const value = stackAttribute(block, 'value');
          if (type && value && !invalidReferences.has(block)) {
            try {
              const evaluated = evaluateExpression(value.value, { scope, moduleDirectory: path });
              convertValueToType(evaluated, type);
            } catch (error) {
              diagnostics.push(expressionDiagnostic(error, 'Invalid result for output value',
                'The result value does not match the declared type constraint: ', value.range));
            }
          }
        }
      }
      validated.set(path, result);
      return result;
    } catch (error) {
      diagnostics.push(error instanceof StackBundleError ? error.diagnostic : {
        severity: 'error', summary: 'Failed to load stack configuration', detail: errorMessage(error),
      });
      return empty;
    } finally { visiting.delete(path); }
  }

  async function loadStackModule(
    path: string, source: string, version: string | undefined, inputs: ReadonlyMap<string, TerraformValue>,
    ancestors: ReadonlySet<string>, address: string, callBlock?: Block,
  ): Promise<ModuleNode> {
    if (ancestors.has(path)) throw new Error('Module source cycle detected at ' + (address || source) + '.');
    const config = await loadConfiguration(path, { includeSource: true, checkCoreVersion: true });
    diagnostics.push(...config.diagnostics);
    for (const file of config.files) if (file.source !== undefined) sources.set(resolve(path, file.filename), file.source);
    const nextAncestors = new Set([...ancestors, path]);
    const children: ModuleNode[] = [];
    const { scope, calls } = bundleModuleCalls(config, inputs);
    for (const call of calls) {
      if (!call.source) continue;
      const child = await resolveInstalledStackSource(call.source, 'module', call.version, path, root, bundle);
      const childConfig = await loadConfiguration(child.directory, { includeSource: true, checkCoreVersion: true });
      const childInputs = bundleModuleInputs(call.block, childConfig, scope);
      const childAddress = address ? address + '.' + (call.block.labels[0] ?? '') : (call.block.labels[0] ?? '');
      children.push(await loadStackModule(child.directory, call.source, child.version, childInputs, nextAncestors, childAddress, call.block));
    }
    return { address, name: address.split('.').at(-1) ?? '', source, directory: path, configuration: config, children,
      ...(version ? { version } : {}), ...(callBlock ? { callBlock } : {}) };
  }
}

function moduleConfigurations(module: ModuleNode): readonly ConfigurationLoadResult[] {
  return [module.configuration, ...module.children.flatMap(moduleConfigurations)];
}

async function validateVersionFile(directory: string, diagnostics: Diagnostic[]): Promise<void> {
  let contents: string;
  try { contents = await readFile(join(directory, '.terraform-version'), 'utf8'); } catch {
    diagnostics.push({ severity: 'error', summary: 'Missing .terraform-version file',
      detail: 'Terraform Stacks requires a .terraform-version file alongside the root .tfcomponent.hcl files.' });
    return;
  }
  const version = contents.trim();
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
    diagnostics.push({ severity: 'error', summary: 'Invalid .terraform-version file',
      detail: 'The .terraform-version file must contain a valid semantic version number but contained ' + JSON.stringify(contents)
        + ': invalid specification; required format is three positive integers separated by periods.' });
  } else if (version !== TERRAFORM_CORE_VERSION) {
    diagnostics.push({ severity: 'warning', summary: 'Terraform version mismatch',
      detail: 'The installed version of Terraform (' + TERRAFORM_CORE_VERSION + ') does not match the version specified in your .terraform-version file ('
        + version + ').The following diagnostics may be incomplete due to a version mismatch between your installed Terraform version and the version specified in your .terraform-version file.' });
  }
}

function validateStructure(
  blocks: readonly Block[], declarations: Map<string, Block>, locals: Map<string, Expression>,
  variables: Map<string, StackVariable>, outputs: Map<string, TerraformType>, diagnostics: Diagnostic[],
): void {
  for (const block of blocks) {
    const spec = componentBlocks[block.type];
    if (!spec) {
      diagnostics.push({ severity: 'error', summary: 'Unsupported block type',
        detail: 'Blocks of type ' + JSON.stringify(block.type) + ' are not expected here.', range: block.range });
      continue;
    }
    if (block.labels.length !== spec.labels) {
      diagnostics.push({ severity: 'error', summary: 'Invalid block labels', range: block.range });
      continue;
    }
    if (block.labels.some((label) => !isHclIdentifier(label))) diagnostics.push({
      severity: 'error', summary: 'Invalid ' + block.type + ' name',
      detail: 'Names must be valid identifiers: beginning with a letter or underscore, followed by zero or more letters, digits, or underscores.',
      range: block.range,
    });
    const key = [block.type, ...block.labels].join('.');
    if (block.type === 'required_providers') {
      if (declarations.has(key)) diagnostics.push({ severity: 'error', summary: 'Duplicate provider requirements',
        detail: "This stack's provider requirements were already declared.", range: block.range });
      else declarations.set(key, block);
    }
    if (!['locals', 'removed', 'required_providers'].includes(block.type)) {
      if (declarations.has(key)) diagnostics.push({ severity: 'error',
        summary: block.type === 'provider' ? 'Duplicate provider configuration' : 'Duplicate ' + block.type + ' declaration',
        detail: 'An ' + block.type + ' named ' + JSON.stringify(block.labels[0]) + ' was already declared.', range: block.range });
      else declarations.set(key, block);
    }
    const seen = new Set<string>();
    let configSeen = false;
    for (const item of block.body.items) {
      if (block.type === 'locals') {
        if (item.kind !== 'attribute') diagnostics.push({ severity: 'error', summary: 'Unsupported block type', range: item.range });
        else if (locals.has(item.name)) diagnostics.push({ severity: 'error', summary: 'Duplicate local value definition', range: item.range });
        else locals.set(item.name, item.value);
        continue;
      }
      if (block.type === 'required_providers') continue;
      if (item.kind === 'block') {
        if (!spec.nested?.includes(item.type)) diagnostics.push({ severity: 'error', summary: 'Unsupported block type',
          detail: 'Blocks of type ' + JSON.stringify(item.type) + ' are not expected here.', range: item.range });
        else if (block.type === 'provider' && item.type === 'config') {
          if (configSeen) diagnostics.push({ severity: 'error', summary: 'Duplicate config block',
            detail: 'Only one config block is allowed for each provider configuration.', range: item.range });
          configSeen = true;
        }
      } else if (!spec.attributes.includes(item.name)) diagnostics.push({ severity: 'error', summary: 'Unsupported argument',
        detail: 'An argument named ' + JSON.stringify(item.name) + ' is not expected here.', range: item.range });
      else if (seen.has(item.name)) diagnostics.push({ severity: 'error', summary: 'Attribute redefined', range: item.range });
      else seen.add(item.name);
    }
    for (const required of spec.required ?? []) {
      if (!seen.has(required)) {
        diagnostics.push({ severity: 'error', summary: 'Missing required argument',
          detail: 'The argument ' + JSON.stringify(required) + ' is required, but no definition was found.', range: block.range });
        break;
      }
    }
    if (block.type === 'variable' || block.type === 'output') {
      const name = block.labels[0];
      const type = stackAttribute(block, 'type');
      if (!name || !type) continue;
      try {
        const parsed = parseTypeConstraint(type.value);
        if (block.type === 'variable') variables.set(name, { type: parsed, required: !stackAttribute(block, 'default') });
        else outputs.set(name, parsed);
      } catch (error) {
        diagnostics.push({ severity: 'error', summary: 'Invalid type specification', detail: errorMessage(error), range: type.value.range });
      }
    }
    if (['component', 'stack', 'removed'].includes(block.type)) {
      if (block.type === 'removed' && stackAttribute(block, 'from') && !removedStackAddress(block)) {
        diagnostics.push({ severity: 'error', summary: "Invalid 'from' attribute",
          detail: "The 'from' attribute must designate a component or stack that has been removed, in the form of an address such as `component.component_name` or `stack.stack_name`.",
          range: stackAttribute(block, 'from')!.value.range });
      }
      for (const name of ['source', 'version']) {
        const attribute = stackAttribute(block, name);
        if (attribute && staticStackString(attribute.value) === undefined) {
          const references = referencesInExpression(attribute.value);
          const calls = new Set<string>();
          referencesInExpression(attribute.value, undefined, calls);
          for (const reference of references) diagnostics.push({ severity: 'error', summary: 'Variables not allowed',
            detail: 'Variables may not be used here.', range: reference.range });
          if (calls.size) diagnostics.push({ severity: 'error', summary: 'Function calls not allowed',
            detail: 'Functions may not be called here.', range: attribute.value.range });
          diagnostics.push({ severity: 'error', summary: 'Unsuitable value type',
            detail: 'Unsuitable value: value must be known', range: attribute.value.range });
        }
      }
    }
  }
}

function interfaceForModule(configuration: ConfigurationLoadResult): StackInterface {
  const variables = new Map<string, StackVariable>();
  const outputs = new Map<string, TerraformType>();
  for (const item of configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])) {
    if (item.kind !== 'block' || !item.labels[0]) continue;
    if (item.type === 'variable') {
      const type = stackAttribute(item, 'type');
      let parsed: TerraformType = dynamicType;
      try { if (type) parsed = parseTypeConstraint(type.value); } catch { /* Module diagnostics report invalid types. */ }
      variables.set(item.labels[0], { type: parsed, required: !stackAttribute(item, 'default') });
    } else if (item.type === 'output') outputs.set(item.labels[0], dynamicType);
  }
  return { variables, outputs };
}

function stackScope(
  variables: ReadonlyMap<string, StackVariable>, locals: ReadonlyMap<string, Expression>,
  interfaces: ReadonlyMap<string, StackInterface>, directory: string, diagnostics: Diagnostic[],
): Record<string, TerraformValue> {
  const varValues = new Map([...variables].map(([name, value]) => [name, unknownValue(value.type)]));
  const localValues = new Map([...locals.keys()].map((name) => [name, unknownValue()]));
  const components = new Map<string, TerraformValue>();
  const stacks = new Map<string, TerraformValue>();
  for (const [address, item] of interfaces) {
    const [kind, name] = address.split('.');
    const value = kind === 'component' ? unknownValue()
      : objectValue(new Map([...item.outputs].map(([key, type]) => [key, unknownValue(type)])));
    (kind === 'component' ? components : stacks).set(name!, value);
  }
  const scope: Record<string, TerraformValue> = {
    var: objectValue(varValues), local: objectValue(localValues), component: objectValue(components), stack: objectValue(stacks),
    each: objectValue(new Map([['key', unknownValue(stringType)], ['value', unknownValue()]])),
  };
  const done = new Set<string>();
  const pending = new Set<string>();
  const evaluateLocal = (name: string): void => {
    if (done.has(name) || pending.has(name)) return;
    const expression = locals.get(name);
    if (!expression) return;
    pending.add(name);
    for (const ref of referencesInExpression(expression)) {
      const target = stepName(ref.steps[0]);
      if (ref.root === 'local' && target) evaluateLocal(target);
    }
    scope.local = objectValue(localValues);
    try { localValues.set(name, evaluateExpression(expression, { scope, moduleDirectory: directory })); } catch (error) {
      if (errorMessage(error).startsWith('Call to unknown function ')) {
        diagnostics.push(expressionDiagnostic(error, 'Invalid local value', '', expression.range));
      }
    }
    scope.local = objectValue(localValues);
    pending.delete(name);
    done.add(name);
  };
  for (const name of locals.keys()) evaluateLocal(name);
  return scope;
}

function validateReferences(
  blocks: readonly Block[], declarations: ReadonlyMap<string, Block>, locals: ReadonlyMap<string, Expression>,
  diagnostics: Diagnostic[],
): ReadonlySet<Block> {
  const invalid = new Set<Block>();
  for (const block of blocks) for (const ref of referencesInBody(block)) {
    const special = block.type === 'removed' ? stackAttribute(block, 'from')
      : block.type === 'component' ? stackAttribute(block, 'depends_on') : undefined;
    if (special && ref.range.start.offset >= special.value.range.start.offset
      && ref.range.end.offset <= special.value.range.end.offset) continue;
    const first = stepName(ref.steps[0]);
    if (!first) continue;
    let summary: string | undefined;
    let detail: string | undefined;
    if (ref.root === 'var' && !declarations.has('variable.' + first)) {
      summary = 'Reference to undeclared input variable';
      detail = 'There is no variable ' + JSON.stringify(first) + ' block declared in this stack.';
    } else if (ref.root === 'local' && !locals.has(first)) {
      summary = 'Reference to undeclared local value';
      detail = 'There is no local ' + JSON.stringify(first) + ' declared in this stack.';
    } else if ((ref.root === 'component' || ref.root === 'stack') && !declarations.has(ref.root + '.' + first)) {
      summary = 'Reference to undeclared ' + ref.root;
      detail = 'There is no ' + ref.root + ' ' + JSON.stringify(first) + ' declared in this stack.';
    }
    if (summary && detail) {
      invalid.add(block);
      diagnostics.push({ severity: 'error', summary, detail, range: ref.range });
    }
  }
  return invalid;
}

function validateDependsOn(blocks: readonly Block[], declarations: ReadonlyMap<string, Block>, diagnostics: Diagnostic[]): void {
  for (const block of blocks) {
    const attribute = block.type === 'component' ? stackAttribute(block, 'depends_on') : undefined;
    if (!attribute) continue;
    const value = attribute.value.kind === 'group' ? attribute.value.expression : attribute.value;
    if (value.kind !== 'tuple') {
      diagnostics.push({ severity: 'error', summary: 'Invalid depends_on target',
        detail: 'The depends_on argument requires a static list of component or stack references.', range: value.range });
      continue;
    }
    for (const item of value.items) {
      const target = item.kind === 'traversal' && item.steps.length === 1 && item.steps[0]?.kind === 'attribute'
        ? item.root + '.' + item.steps[0].name : undefined;
      if (target && (item.kind === 'traversal' && ['component', 'stack'].includes(item.root))) {
        if (declarations.has(target)) continue;
        diagnostics.push({ severity: 'error', summary: 'Invalid depends_on target',
          detail: 'The depends_on reference ' + JSON.stringify(target) + ' does not exist.', range: item.range });
      } else {
        const reference = referencesInExpression(item)[0];
        const name = reference ? [reference.root, ...reference.steps.map((step) => stepName(step) ?? '')].join('.') : 'an invalid expression';
        diagnostics.push({ severity: 'error', summary: 'Invalid depends_on target',
          detail: 'The depends_on argument must refer to an embedded stack or component, but this reference refers to ' + JSON.stringify(name) + '.',
          range: item.range });
      }
    }
  }
}

function validateDependencyCycles(blocks: readonly Block[], locals: ReadonlyMap<string, Expression>, diagnostics: Diagnostic[]): void {
  const graph = new Map<string, string[]>();
  const dependencies = (references: readonly TraversalExpression[]) => references.flatMap((ref) => {
    const name = stepName(ref.steps[0]);
    return name && ['local', 'component', 'stack'].includes(ref.root) ? [ref.root + '.' + name] : [];
  });
  for (const [name, expression] of locals) graph.set('local.' + name, dependencies(referencesInExpression(expression)));
  for (const block of blocks) {
    if ((block.type === 'component' || block.type === 'stack') && block.labels[0]) {
      graph.set(block.type + '.' + block.labels[0], dependencies(referencesInBody(block)));
    }
  }
  const done = new Set<string>();
  const path: string[] = [];
  const reported = new Set<string>();
  function visit(node: string): void {
    const index = path.indexOf(node);
    if (index >= 0) {
      const cycle = path.slice(index);
      const key = [...cycle].sort().join(',');
      if (!reported.has(key)) {
        reported.add(key);
        diagnostics.push({ severity: 'error', summary: 'Self-dependent items in configuration',
          detail: 'The following items in your configuration form a circular dependency chain through their references: '
            + cycle.map((item) => ' - ' + item).join('') });
      }
      return;
    }
    if (done.has(node)) return;
    path.push(node);
    for (const next of graph.get(node) ?? []) visit(next);
    path.pop();
    done.add(node);
  }
  for (const node of graph.keys()) visit(node);
}

function validateInputs(
  block: Block, variables: ReadonlyMap<string, StackVariable>, scope: Readonly<Record<string, TerraformValue>>,
  directory: string, diagnostics: Diagnostic[],
): void {
  const attribute = stackAttribute(block, 'inputs');
  const required = [...variables].filter(([, variable]) => variable.required).map(([name]) => name);
  if (!attribute) {
    if (required.length) diagnostics.push({ severity: 'error', summary: 'Missing required inputs for ' + block.type,
      detail: 'Must provide "inputs" argument to define the ' + block.type + "'s input variables: attribute "
        + JSON.stringify(required[0]) + ' is required.', range: block.range });
    return;
  }
  try {
    const value = evaluateExpression(attribute.value, { scope, moduleDirectory: directory });
    if (value.state === 'unknown') return;
    if (value.state !== 'known' || !value.value || !(value.value instanceof Map)) throw new Error('An object is required.');
    const fields = value.value as ReadonlyMap<string, TerraformValue>;
    for (const name of required) if (!fields.has(name)) throw new Error('attribute ' + JSON.stringify(name) + ' is required.');
    for (const [name, input] of fields) {
      const variable = variables.get(name);
      if (variable) {
        try { convertValueToType(input, variable.type); } catch (error) {
          throw new Error('attribute ' + JSON.stringify(name) + ': ' + errorMessage(error));
        }
      }
    }
  } catch (error) {
    diagnostics.push(expressionDiagnostic(error, 'Invalid inputs for ' + block.type,
      'Invalid input variable definition object: ', attribute.range));
  }
}

function expressionDiagnostic(error: unknown, summary: string, prefix: string, range: Expression['range']): Diagnostic {
  const message = errorMessage(error);
  const unknownFunction = /^Call to unknown function "([^"]+)"/.exec(message);
  if (unknownFunction) return { severity: 'error', summary: 'Call to unknown function',
    detail: 'There is no function named ' + JSON.stringify(unknownFunction[1]) + '.', range: error instanceof EvaluationError ? error.range ?? range : range };
  return { severity: 'error', summary, detail: prefix + message.replace(/^A (number|string|bool|list|map|object|tuple|set) is required\.$/i,
    (_match, type: string) => 'a ' + type.toLowerCase() + ' is required.'), range };
}

function stepName(step: TraversalStep | undefined): string | undefined {
  if (step?.kind === 'attribute') return step.name;
  if (step?.kind === 'index' && step.expression.kind === 'literal' && step.expression.literalType === 'string') {
    return String(step.expression.value);
  }
  return undefined;
}

function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }

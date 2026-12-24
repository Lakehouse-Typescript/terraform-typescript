import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

export function fixtureFetch(read, save) {
  return async (input, options = {}) => {
    const url = new URL(input);
    const method = options.method ?? 'GET';
    const headers = new Headers(options.headers);
    const state = read();
    const path = url.pathname;
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : undefined;
    state.events.push({ method, path, query: url.search, authorized: headers.has('authorization'), body });
    const reply = (value, status = 200) => {
      save(state);
      return value === undefined ? new Response(null, { status }) : Response.json(value, { status });
    };
    if (url.hostname === 'storage.example.test') {
      if (headers.has('authorization')) return reply(undefined, 403);
      if (path.startsWith('/configuration/')) {
        const version = state.configurationVersions?.[path.split('/').at(-1)];
        if (method !== 'PUT' || !version || !(options.body instanceof Blob)) return reply(undefined, 400);
        version.status = state.failConfigurationProcessing ? 'errored' : 'uploaded';
        version.size = options.body.size;
        return reply(undefined, 200);
      }
      if (path.startsWith('/logs/')) {
        save(state);
        if (path.includes('/plan/') && state.structuredPlanLogs) return new Response(state.structuredPlanLogs);
        return new Response(path.includes('/apply/') ? 'Apply complete!\n' : 'Plan complete.\n');
      }
      if (path.startsWith('/plans/')) {
        return reply(state.remotePlan ?? defaultPlan());
      }
      const item = state.workspaces[decodeURIComponent(path.split('/').at(-1))];
      if (!item?.state) return reply(undefined, 404);
      save(state);
      return new Response(item.state, { headers: { 'content-type': 'application/json' } });
    }
    if (url.hostname !== 'example.test' || headers.get('authorization') !== 'Bearer fixture-token') {
      return reply(undefined, 401);
    }
    if (path === '/.well-known/terraform.json') return reply({ 'tfe.v2': '/api/v2/' });
    if (path === '/api/v2/ping') {
      save(state);
      return new Response(null, { headers: state.apiVersion ? { 'TFP-API-Version': state.apiVersion } : {} });
    }
    const parts = path.split('/').filter(Boolean).slice(2).map(decodeURIComponent);
    const workspaceData = (item) => ({
      id: 'ws-' + item.name, type: 'workspaces',
      attributes: { name: item.name, 'execution-mode': item.mode ?? 'local', locked: !!item.locked, 'tag-names': item.tags ?? [],
        'working-directory': item.workingDirectory ?? '', 'vcs-repo': item.vcsRepo ?? null,
        permissions: { 'can-read-state-versions': item.canRead !== false, 'can-queue-run': item.canPlan !== false,
          'can-queue-apply': item.canApply !== false } },
      relationships: { 'current-state-version': { data: item.state ? { id: 'sv-' + item.name, type: 'state-versions' } : null },
        project: { data: item.project ? { id: item.project, type: 'projects' } : null } },
    });
    if (parts[0] === 'organizations' && parts[1] === 'org' && parts[2] === 'projects') {
      if (method === 'GET') return reply({ data: Object.entries(state.projects ?? {}).map(([name, id]) => ({
        id, type: 'projects', attributes: { name },
      })) });
      if (method === 'POST') {
        const name = body.data.attributes.name;
        const id = 'prj-' + name;
        (state.projects ??= {})[name] = id;
        return reply({ data: { id, type: 'projects', attributes: { name } } }, 201);
      }
    }
    if (parts[0] === 'organizations' && parts[1] === 'org' && parts[2] === 'workspaces') {
      if (method === 'GET' && parts[3]) {
        const item = state.workspaces[parts[3]];
        return item ? reply({ data: workspaceData(item) }) : reply(undefined, 404);
      }
      if (method === 'GET') {
        let items = Object.values(state.workspaces);
        const tags = url.searchParams.get('search[tags]')?.split(',') ?? [];
        items = items.filter((item) => tags.every((tag) => (item.tags ?? []).includes(tag)));
        const project = url.searchParams.get('filter[project][id]');
        if (project) items = items.filter((item) => item.project === project);
        for (let i = 0; url.searchParams.has('filter[tagged][' + i + '][key]'); i += 1) {
          const key = url.searchParams.get('filter[tagged][' + i + '][key]');
          const value = url.searchParams.get('filter[tagged][' + i + '][value]');
          items = items.filter((item) => item.bindings?.[key] === value);
        }
        const page = Number(url.searchParams.get('page[number]') ?? '1');
        const size = state.pageSize ?? 100;
        const next = page * size < items.length ? page + 1 : null;
        return reply({ data: items.slice((page - 1) * size, page * size).map(workspaceData),
          meta: { pagination: { 'next-page': next } } });
      }
      if (method === 'POST') {
        const attributes = body.data.attributes;
        const name = attributes.name;
        if (state.workspaces[name]) return reply(undefined, 409);
        const relationships = body.data.relationships ?? {};
        const item = { name, mode: attributes['execution-mode'] ?? state.defaultExecutionMode ?? 'local',
          tags: relationships.tags?.data.map((tag) => tag.attributes.name) ?? [],
          bindings: Object.fromEntries((relationships['tag-bindings']?.data ?? []).map((tag) => [tag.attributes.key, tag.attributes.value])),
          project: relationships.project?.data.id };
        state.workspaces[name] = item;
        return reply({ data: workspaceData(item) }, 201);
      }
    }
    if (parts[0] === 'configuration-versions' && method === 'GET') {
      const version = state.configurationVersions?.[parts[1]];
      return version ? reply({ data: { id: parts[1], type: 'configuration-versions', attributes: version } }) : reply(undefined, 404);
    }
    if (parts[0] === 'runs' && parts[1] === undefined && method === 'POST') {
      const attributes = body.data.attributes;
      const id = 'run-' + String(Object.keys(state.runs ?? {}).length + 1);
      const run = { id, workspace: body.data.relationships.workspace.data.id,
        status: state.remoteStatus ?? (attributes['plan-only'] || state.remoteNoChanges ? 'planned_and_finished'
          : attributes['save-plan'] ? 'planned_and_saved' : 'policy_checked'),
        changed: !state.remoteNoChanges, attributes };
      (state.runs ??= {})[id] = run;
      return reply({ data: { id, type: 'runs', attributes: {} } }, 201);
    }
    if (parts[0] === 'runs' && parts[1]) {
      const run = state.runs?.[parts[1]];
      if (!run) return reply(undefined, 404);
      if (parts[2] === 'actions' && method === 'POST') {
        if (parts[3] === 'apply' && ['policy_checked', 'planned_and_saved'].includes(run.status)) run.status = 'applied';
        else if (parts[3] === 'discard') run.status = 'discarded';
        else if (parts[3] === 'cancel' && run.status === 'pending') run.status = 'canceled';
        else return reply(undefined, 409);
        return reply({ data: { id: run.id, type: 'runs', attributes: { status: run.status } } });
      }
      if (method === 'GET') {
        const confirmable = ['policy_checked', 'planned_and_saved'].includes(run.status);
        return reply({ data: { id: run.id, type: 'runs', attributes: { ...(!state.omitRunStatus ? { status: run.status } : {}), 'has-changes': run.changed,
          'is-destroy': run.attributes['is-destroy'], 'refresh-only': run.attributes['refresh-only'],
          actions: state.invalidRunActions ? [] : { 'is-confirmable': confirmable, 'is-discardable': confirmable,
            'is-cancelable': run.status === 'pending' } },
          relationships: { workspace: { data: { id: run.workspace, type: 'workspaces' } },
            plan: { data: state.omitRunPlan ? null : { id: 'plan-' + run.id, type: 'plans' } },
            apply: { data: run.status === 'applied' ? { id: 'apply-' + run.id, type: 'applies' } : null } } } });
      }
    }
    if (parts[0] === 'plans' && parts[1] && method === 'GET') {
      if (parts[2] === 'json-output' || parts[2] === 'json-output-redacted') {
        if (state.failPlanDownload) return reply(undefined, 503);
        save(state);
        return new Response(null, { status: 307, headers: { location: 'https://storage.example.test/plans/' + parts[1] } });
      }
      return reply({ data: { id: parts[1], type: 'plans', attributes: state.omitLogUrl ? {} : {
        'log-read-url': 'https://storage.example.test/logs/plan/' + parts[1],
      } } });
    }
    if (parts[0] === 'applies' && parts[1] && method === 'GET') {
      return reply({ data: { id: parts[1], type: 'applies', attributes: state.omitLogUrl ? {} : {
        'log-read-url': 'https://storage.example.test/logs/apply/' + parts[1],
      } } });
    }
    if (parts[0] === 'workspaces' && parts[1]?.startsWith('ws-')) {
      const name = parts[1].slice(3);
      const item = state.workspaces[name];
      if (!item) return reply(undefined, 404);
      if (parts[2] === 'configuration-versions' && method === 'POST') {
        const id = 'cv-' + String(Object.keys(state.configurationVersions ?? {}).length + 1);
        const version = { status: 'pending', ...(!state.omitConfigurationUploadUrl
          ? { 'upload-url': 'https://storage.example.test/configuration/' + id } : {}) };
        (state.configurationVersions ??= {})[id] = version;
        return reply({ data: { id, type: 'configuration-versions', attributes: version } }, 201);
      }
      if (parts[2] === 'current-state-version' && method === 'GET') {
        return item.state ? reply({ data: { id: 'sv-' + name, type: 'state-versions', attributes: {
          'hosted-state-download-url': 'https://storage.example.test/state/' + name,
        } } }) : reply(undefined, 404);
      }
      if (parts[2] === 'state-versions' && method === 'POST') {
        const attributes = body.data.attributes;
        const source = Buffer.from(attributes.state, 'base64');
        const parsed = JSON.parse(source);
        if (!item.locked || state.failUpload || createHash('md5').update(source).digest('hex') !== attributes.md5
          || parsed.serial !== attributes.serial || parsed.lineage !== attributes.lineage) return reply(undefined, 409);
        item.state = source.toString();
        return reply({ data: { id: 'sv-' + name, type: 'state-versions', attributes: { status: 'finalized' } } }, 201);
      }
      if (parts[2] === 'relationships' && method === 'POST') {
        if (parts[3] === 'tags') item.tags = [...new Set([...(item.tags ?? []), ...body.data.map((tag) => tag.attributes.name)])];
        if (parts[3] === 'tag-bindings') item.bindings = { ...item.bindings,
          ...Object.fromEntries(body.data.map((tag) => [tag.attributes.key, tag.attributes.value])) };
        return reply(undefined, 204);
      }
      if (parts[2] === 'actions') {
        const action = parts[3];
        if (action === 'lock') {
          if (item.locked) return reply(undefined, 409);
          item.locked = true;
          return reply({ data: workspaceData(item) });
        }
        if (action === 'unlock' || action === 'force-unlock') {
          item.locked = false;
          return reply({ data: workspaceData(item) });
        }
        if (action === 'safe-delete') {
          delete state.workspaces[name];
          return reply(undefined, 204);
        }
      }
      if (method === 'DELETE') {
        delete state.workspaces[name];
        return reply(undefined, 204);
      }
    }
    return reply(undefined, 404);
  };
}

function defaultPlan() {
  return { format_version: '1.2', terraform_version: '1.17.3', resource_changes: [{
    address: 'terraform_data.example', mode: 'managed', type: 'terraform_data', name: 'example',
    provider_name: 'terraform.io/builtin/terraform',
    change: { actions: ['create'], before: null, after: { input: 'hello' }, after_unknown: {}, before_sensitive: {}, after_sensitive: {} },
  }], output_changes: {} };
}

if (process.env.TERRAFORM_HCP_FIXTURE) {
  const filename = process.env.TERRAFORM_HCP_FIXTURE;
  globalThis.fetch = fixtureFetch(
    () => JSON.parse(readFileSync(filename, 'utf8')),
    (state) => writeFileSync(filename, JSON.stringify(state)),
  );
}

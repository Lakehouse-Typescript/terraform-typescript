import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { decode, encode, ExtData } from '@msgpack/msgpack';
import forge from 'node-forge';
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const proto = fileURLToPath(new URL('../../proto/tfplugin6.proto', import.meta.url));
const definition = protoLoader.loadSync(proto, { keepCase: true });
const service = grpc.loadPackageDefinition(definition).tfplugin6.Provider.service;
const wire = (value) => ({ msgpack: Buffer.from(encode(value)) });
const value = (dynamic) => dynamic?.msgpack?.length ? decode(dynamic.msgpack) : null;
const identity = (id) => ({ identity_data: wire({ id }) });
const rawIdentity = (value) => ({ identity_data: wire(value) });
const unknown = () => new ExtData(0, Uint8Array.of(0));
const attribute = (name, flags) => ({ name, type: Buffer.from('"string"'), ...flags });
const nested = (type_name, nesting, block) => ({ type_name, nesting, block });
const resourceSchema = { version: 0, block: { attributes: [
  attribute('id', { computed: true }), attribute('name', { required: true }),
] } };
const trace = (event, request) => {
  if (process.env.TF_IDENTITY_FIXTURE_TRACE) appendFileSync(process.env.TF_IDENTITY_FIXTURE_TRACE,
    JSON.stringify({ event, identity: value((request.current_identity ?? request.prior_identity ?? request.planned_identity ?? request.identity)?.identity_data) }) + '\n');
};
const server = new grpc.Server();
server.addService(service, {
  GetProviderSchema: (_call, done) => {
    const writeOnly = attribute('secret', { optional: true, write_only: true });
    const nestedWriteOnly = process.env.TF_IDENTITY_FIXTURE_NESTED_WRITE_ONLY_SCHEMA === '1';
    const itemSchema = {
      ...resourceSchema,
      block: {
        attributes: [
          ...resourceSchema.block.attributes,
          ...(process.env.TF_IDENTITY_FIXTURE_WRITE_ONLY_SCHEMA === '1' ? [writeOnly] : []),
          ...(nestedWriteOnly ? [
            attribute('nested_single', { optional: true, nested_type: { nesting: 1, attributes: [writeOnly] } }),
            attribute('nested_list', { optional: true, nested_type: { nesting: 2, attributes: [writeOnly] } }),
            attribute('nested_set', { optional: true, nested_type: { nesting: 3, attributes: [writeOnly] } }),
            attribute('nested_map', { optional: true, nested_type: { nesting: 4, attributes: [writeOnly] } }),
          ] : []),
        ],
        ...(nestedWriteOnly ? { block_types: [
          nested('block_single', 1, { attributes: [writeOnly] }),
          nested('block_group', 5, { attributes: [writeOnly] }),
          nested('block_list', 2, { attributes: [writeOnly] }),
          nested('block_set', 3, { attributes: [writeOnly] }),
          nested('block_map', 4, { attributes: [writeOnly] }),
        ] } : {}),
      },
    };
    done(null, {
    ...(process.env.TF_IDENTITY_FIXTURE_SCHEMA_WARNING === '1' ? {
      diagnostics: [{ severity: 'WARNING', summary: 'Fixture schema warning.', detail: 'Fixture schema warning detail.' }],
    } : {}),
    ...(process.env.TF_IDENTITY_FIXTURE_SCHEMA_SPARSE_WARNING === '1' ? {
      diagnostics: [{ severity: 'WARNING' }],
    } : {}),
    ...(process.env.TF_IDENTITY_FIXTURE_SCHEMA_DIAGNOSTIC_DEFAULTS === '1' ? {
      diagnostics: [{ severity: 0 }],
    } : {}),
    ...(process.env.TF_IDENTITY_FIXTURE_SCHEMA_ERROR === '1' ? {
      diagnostics: [{ severity: 'ERROR', summary: 'Fixture schema error.' }],
    } : {}),
    ...(process.env.TF_IDENTITY_FIXTURE_MOVE_SUPPORTED === '1'
      || process.env.TF_IDENTITY_FIXTURE_GENERATE_CONFIG === '1'
      || process.env.TF_IDENTITY_FIXTURE_PLAN_DESTROY === '1' ? {
        server_capabilities: {
          ...(process.env.TF_IDENTITY_FIXTURE_MOVE_SUPPORTED === '1' ? { move_resource_state: true } : {}),
          ...(process.env.TF_IDENTITY_FIXTURE_GENERATE_CONFIG === '1' ? { generate_resource_config: true } : {}),
          ...(process.env.TF_IDENTITY_FIXTURE_PLAN_DESTROY === '1' ? { plan_destroy: true } : {}),
        },
      } : {}),
    provider: { block: {
      attributes: [attribute('token', { optional: true })],
      ...(process.env.TF_IDENTITY_FIXTURE_NESTED_PROVIDER_SCHEMA === '1' ? { block_types: [
        nested('provider_single', 1, { attributes: [attribute('value', { optional: true })] }),
        nested('provider_group', 5, { attributes: [attribute('value', { optional: true })] }),
        nested('provider_list', 2, { attributes: [attribute('value', { optional: true })] }),
        nested('provider_set', 3, { attributes: [attribute('value', { optional: true })] }),
        nested('provider_map', 4, { attributes: [attribute('value', { optional: true })] }),
      ] } : {}),
    } },
    resource_schemas: {
      ...(process.env.TF_IDENTITY_FIXTURE_OMIT_ITEM === '1' ? {} : {
        example_item: { ...itemSchema, version: Number(process.env.TF_IDENTITY_FIXTURE_VERSION ?? 0) },
      }),
      example_renamed: { ...resourceSchema, version: Number(process.env.TF_IDENTITY_FIXTURE_VERSION ?? 0) },
    },
    ...(process.env.TF_IDENTITY_FIXTURE_EPHEMERAL_SCHEMA === '1' ? {
      ephemeral_resource_schemas: { example_item: itemSchema },
    } : {}),
    data_source_schemas: process.env.TF_IDENTITY_FIXTURE_OMIT_DATA === '1' ? {} : { example_lookup: { version: Number(process.env.TF_IDENTITY_FIXTURE_DATA_VERSION ?? 0), block: { attributes: [
      attribute('id', { computed: true }), attribute('name', { required: true }),
    ] } } },
    });
  },
  GetResourceIdentitySchemas: (_call, done) => {
    trace('identity_schemas', {});
    if (process.env.TF_IDENTITY_FIXTURE_IDENTITY_RPC_UNIMPLEMENTED === '1') {
      done({ code: grpc.status.UNIMPLEMENTED, message: 'identity schema RPC is unavailable' });
      return;
    }
    if (process.env.TF_IDENTITY_FIXTURE_IDENTITY_RPC_UNIMPLEMENTED_MESSAGE === '1') {
      done({ code: grpc.status.INTERNAL, message: 'UNIMPLEMENTED identity schema RPC' });
      return;
    }
    if (process.env.TF_IDENTITY_FIXTURE_IDENTITY_RPC_ERROR === '1') {
      done({ code: grpc.status.INTERNAL, message: 'fixture identity schemas failed' });
      return;
    }
    done(null, {
      ...(process.env.TF_IDENTITY_FIXTURE_IDENTITY_SCHEMA_ERROR === '1' ? {
        diagnostics: [{ severity: 'ERROR', summary: 'Fixture identity schema error.' }],
      } : {}),
      ...(process.env.TF_IDENTITY_FIXTURE_IDENTITY_SCHEMA_SPARSE_WARNING === '1' ? {
        diagnostics: [{ severity: 'WARNING' }],
      } : {}),
      identity_schemas: {
    ...(process.env.TF_IDENTITY_FIXTURE_OMIT_ITEM_IDENTITY === '1' ? {} : {
    example_item: { version: Number(process.env.TF_IDENTITY_FIXTURE_IDENTITY_VERSION ?? process.env.TF_IDENTITY_FIXTURE_VERSION ?? 0), identity_attributes: [
        { name: 'id', type: Buffer.from('"string"'), required_for_import: true },
      ] },
    }),
      ...(process.env.TF_IDENTITY_FIXTURE_OMIT_RENAMED_IDENTITY === '1' ? {} : {
        example_renamed: { version: 0, identity_attributes: [
          { name: 'id', type: Buffer.from('"string"'), required_for_import: true },
        ] },
      }),
      },
    });
  },
  ValidateProviderConfig: (_call, done) => done(null, process.env.TF_IDENTITY_FIXTURE_PROVIDER_VALIDATION_ERROR === '1' ? {
    diagnostics: [{ severity: 'ERROR', summary: 'Provider configuration rejected by fixture.' }],
  } : {}),
  ConfigureProvider: (_call, done) => done(null, process.env.TF_IDENTITY_FIXTURE_PROVIDER_CONFIGURATION_ERROR === '1' ? {
    diagnostics: [{ severity: 'ERROR', summary: 'Provider configuration failed in fixture.' }],
  } : {}),
  ValidateResourceConfig: (_call, done) => done(null, {}),
  ValidateDataResourceConfig: (_call, done) => done(null, {}),
  ReadDataSource: (call, done) => {
    const config = value(call.request.config);
    if (process.env.TF_IDENTITY_FIXTURE_DATA_DEFERRED === '1') {
      done(null, { deferred: { reason: 1 } });
      return;
    }
    if (process.env.TF_IDENTITY_FIXTURE_DATA_MISSING_STATE === '1') {
      done(null, {});
      return;
    }
    if (process.env.TF_IDENTITY_FIXTURE_DATA_EMPTY_STATE === '1') {
      done(null, { state: {} });
      return;
    }
    if (process.env.TF_IDENTITY_FIXTURE_DATA_INCOMPLETE === '1') {
      done(null, { state: wire({ ...config, id: unknown() }) });
      return;
    }
    done(null, { state: wire({ ...config, id: `id-${config.name}` }) });
  },
  UpgradeResourceState: (call, done) => {
    if (process.env.TF_IDENTITY_FIXTURE_UPGRADE_DIAGNOSTIC === '1') {
      done(null, { diagnostics: [{ severity: 'ERROR', summary: 'Upgrade rejected by fixture.' }] });
      return;
    }
    done(null, { upgraded_state: wire(JSON.parse(call.request.raw_state.json.toString('utf8'))) });
  },
  UpgradeResourceIdentity: (call, done) => {
    trace('upgrade_identity', call.request);
    done(null, { upgraded_identity: { identity_data: wire(JSON.parse(call.request.raw_identity.json.toString('utf8'))) } });
  },
  MoveResourceState: (call, done) => {
    const sourceState = JSON.parse(call.request.source_state.json.toString('utf8'));
    if (process.env.TF_IDENTITY_FIXTURE_MOVE_DIAGNOSTIC === '1') {
      done(null, { diagnostics: [{ severity: 'ERROR', summary: 'Move rejected by fixture.' }] });
      return;
    }
    const targetState = process.env.TF_IDENTITY_FIXTURE_MOVE_INCOMPLETE === '1'
      ? { ...sourceState, id: unknown() } : sourceState;
    const targetId = process.env.TF_IDENTITY_FIXTURE_MOVE_IDENTITY_INCOMPLETE === '1'
      ? unknown() : sourceState.id;
    done(null, {
      target_state: wire(targetState),
      target_private: Buffer.from('migrated-private'),
      target_identity: identity(targetId),
    });
  },
  PlanResourceChange: (call, done) => {
    const request = call.request;
    trace('plan', request);
    const prior = value(request.prior_state);
    const proposed = value(request.proposed_new_state);
    if (!proposed) {
      if (process.env.TF_IDENTITY_FIXTURE_DESTROY_DEFERRED === '1') {
        return done(null, { deferred: { reason: 1 } });
      }
      if (process.env.TF_IDENTITY_FIXTURE_DESTROY_NON_NULL === '1') {
        return done(null, { planned_state: wire(prior ?? { id: 'id-one', name: 'one' }) });
      }
      return done(null, { planned_state: wire(null) });
    }
    if (process.env.TF_IDENTITY_FIXTURE_PLAN_DEFERRED === '1') {
      return done(null, { deferred: { reason: 1 } });
    }
    if (process.env.TF_IDENTITY_FIXTURE_PLAN_REPLACEMENT_DEFERRED === '1' && !prior) {
      return done(null, { deferred: { reason: 1 } });
    }
    if (process.env.TF_IDENTITY_FIXTURE_PLAN_MISSING_STATE === '1') return done(null, {});
    const id = prior?.id ?? unknown();
    const plannedId = process.env.TF_IDENTITY_FIXTURE_KNOWN_PLAN ? prior?.id ?? `id-${proposed.name}` : id;
    const plannedIdentity = process.env.TF_IDENTITY_FIXTURE_UNKNOWN_PLAN_IDENTITY === '1' ? unknown() : plannedId;
    done(null, {
      planned_state: wire({ ...proposed, id }),
      planned_identity: identity(plannedIdentity),
      ...(process.env.TF_IDENTITY_FIXTURE_REPLACE_ON_NAME === '1' && prior && prior.name !== proposed.name
        ? { requires_replace: [{ steps: [{ attribute_name: 'name' }] }] } : {}),
      ...(process.env.TF_IDENTITY_FIXTURE_LEGACY_TYPE_SYSTEM === '1' ? { legacy_type_system: true } : {}),
    });
  },
  ApplyResourceChange: (call, done) => {
    const request = call.request;
    trace('apply', request);
    const planned = value(request.planned_state);
    if (process.env.TF_IDENTITY_FIXTURE_APPLY_DIAGNOSTIC === '1') {
      done(null, { diagnostics: [{ severity: 'ERROR', summary: 'Apply rejected by fixture.' }] });
      return;
    }
    if (!planned) {
      const newState = process.env.TF_IDENTITY_FIXTURE_NON_NULL_DELETE === '1'
        ? { id: 'id-one', name: 'one' }
        : null;
      return done(null, { new_state: wire(newState) });
    }
    if (process.env.TF_IDENTITY_FIXTURE_UNKNOWN_APPLY_STATE === '1') {
      return done(null, { new_state: wire({ ...planned, id: unknown() }) });
    }
    if (process.env.TF_IDENTITY_FIXTURE_NULL_APPLY_STATE === '1') {
      return done(null, { new_state: wire(null) });
    }
    const id = typeof planned.id === 'string' ? planned.id : `id-${planned.name}`;
    done(null, { new_state: wire({ ...planned, id }), new_identity: identity(id) });
  },
  ReadResource: (call, done) => {
    const request = call.request;
    trace('read', request);
    const current = value(request.current_state);
    const mode = process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE;
    if (mode === 'read-diagnostic') return done(null, {
      diagnostics: [{ severity: 'ERROR', summary: 'Fixture read failed.' }],
    });
    if (mode === 'read-warning') return done(null, {
      diagnostics: [{ severity: 'WARNING' }],
      new_state: wire(current),
      private: request.private,
      ...(current ? { new_identity: identity(current.id) } : {}),
    });
    if (mode === 'read-invalid-diagnostic') return done(null, { diagnostics: [null] });
    if (mode === 'read-deferred') return done(null, { deferred: { reason: 1 } });
    if (mode === 'read-missing-state') return done(null, {});
    if (mode === 'read-null-state') return done(null, { new_state: wire(null) });
    if (mode === 'read-unknown-state') return done(null, { new_state: wire(unknown()) });
    if (mode === 'read-unknown-attribute') return done(null, {
      new_state: wire({ ...current, id: unknown() }),
    });
    const path = process.env.TERRAFORM_TEST_REFRESH_VALUE_FILE;
    const state = current && path ? { ...current, name: readFileSync(path, 'utf8').trim() } : current;
    done(null, {
      new_state: mode === 'read-json' ? { json: Buffer.from(JSON.stringify(state ?? null)) } : wire(state),
      private: request.private,
      ...(state && mode !== 'read-no-identity' && process.env.TF_IDENTITY_FIXTURE_READ_NO_IDENTITY !== '1'
        ? { new_identity: mode === 'read-unknown-identity' ? rawIdentity(unknown())
          : mode === 'read-null-identity' ? rawIdentity(null) : identity(state.id) } : {}),
    });
  },
  ImportResourceState: (call, done) => {
    const request = call.request;
    trace('import', request);
    const mode = process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE;
    if (mode === 'import-diagnostic') return done(null, {
      diagnostics: [{ severity: 'ERROR', summary: 'Fixture import failed.' }],
    });
    if (mode === 'import-deferred') return done(null, { deferred: { reason: 1 } });
    if (mode === 'import-empty') return done(null, { imported_resources: [] });
    if (mode === 'import-missing-type') return done(null, { imported_resources: [{}] });
    if (mode === 'import-unknown-type') return done(null, { imported_resources: [{ type_name: 'example_unknown' }] });
    if (mode === 'import-missing-state') return done(null, { imported_resources: [{ type_name: request.type_name }] });
    const id = value(request.identity?.identity_data)?.id ?? request.id;
    if (mode === 'import-null-state') return done(null, {
      imported_resources: [{ type_name: request.type_name, state: wire(null) }],
    });
    if (mode === 'import-unknown-state') return done(null, {
      imported_resources: [{ type_name: request.type_name, state: wire(unknown()) }],
    });
    const nestedWriteOnlyValues = {
      'import-nested-write-only-single-attribute': { nested_single: { secret: 'must not be stored' } },
      'import-nested-write-only-list-attribute': { nested_list: [{ secret: 'must not be stored' }] },
      'import-nested-write-only-set-attribute': { nested_set: [{ secret: 'must not be stored' }] },
      'import-nested-write-only-map-attribute': { nested_map: { west: { secret: 'must not be stored' } } },
      'import-nested-write-only-single-block': { block_single: { secret: 'must not be stored' } },
      'import-nested-write-only-group-block': { block_group: { secret: 'must not be stored' } },
      'import-nested-write-only-list-block': { block_list: [{ secret: 'must not be stored' }] },
      'import-nested-write-only-set-block': { block_set: [{ secret: 'must not be stored' }] },
      'import-nested-write-only-map-block': { block_map: { west: { secret: 'must not be stored' } } },
    };
    const state = {
      id, name: id.replace(/^id-/, ''),
      ...(mode === 'import-write-only-state' ? { secret: 'must not be stored' } : {}),
      ...(nestedWriteOnlyValues[mode] ?? {}),
    };
    const resources = [{
      type_name: request.type_name,
      state: mode === 'import-json-state' ? { json: Buffer.from(JSON.stringify(state)) } : wire(state),
      ...(mode === 'import-no-identity' || process.env.TF_IDENTITY_FIXTURE_IMPORT_NO_IDENTITY === '1'
        ? {} : { identity: mode === 'import-empty-identity'
          ? { identity_data: { msgpack: Buffer.alloc(0), json: Buffer.alloc(0) } }
          : mode === 'import-unknown-identity' ? rawIdentity(unknown())
          : mode === 'import-null-identity' ? rawIdentity(null) : identity(id) }),
      private: mode === 'import-empty-private' ? Buffer.alloc(0) : Buffer.from('import-private'),
    }];
    if (mode === 'import-multiple') resources.push(
      { type_name: request.type_name, state: wire({ id: `${id}-second`, name: 'second' }), identity: identity(`${id}-second`) },
      { type_name: 'example_renamed', state: wire({ id: `${id}-third`, name: 'third' }), identity: identity(`${id}-third`) },
    );
    done(null, { imported_resources: resources });
  },
  GenerateResourceConfig: (call, done) => {
    const mode = process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE;
    if (mode === 'generated-config-diagnostic') return done(null, {
      diagnostics: [{ severity: 'ERROR', summary: 'Fixture config generation failed.' }],
    });
    if (mode === 'generated-config-missing') return done(null, {});
    if (mode === 'generated-config-unknown') return done(null, { config: wire(unknown()) });
    done(null, { config: call.request.state });
  },
  StopProvider: (_call, done) => done(null, {}),
});

let credentials = grpc.ServerCredentials.createInsecure();
let certificate = '';
if (process.env.PLUGIN_CLIENT_CERT) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 3_600_000);
  cert.setSubject([{ name: 'commonName', value: 'localhost' }]);
  cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([{ name: 'basicConstraints', cA: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, keyCertSign: true },
    { name: 'extKeyUsage', serverAuth: true, clientAuth: true },
    { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }] }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  credentials = grpc.ServerCredentials.createSsl(Buffer.from(process.env.PLUGIN_CLIENT_CERT), [{
    private_key: Buffer.from(forge.pki.privateKeyToPem(keys.privateKey)),
    cert_chain: Buffer.from(forge.pki.certificateToPem(cert)),
  }], true);
  certificate = Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes(), 'binary')
    .toString('base64').replace(/=+$/, '');
}
server.bindAsync('127.0.0.1:0', credentials, (error, port) => {
  if (error) throw error;
  process.stdout.write(`1|6|tcp|127.0.0.1:${port}|grpc${certificate ? `|${certificate}` : ''}\n`);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { proposeProviderState } from '../dist/providers/proposed-state.js';
import {
  dynamicType, listValue, mapValue, nullValue, objectValue, setValue, stringType, stringValue, unknownValue,
} from '../dist/runtime/value.js';

const attr = (name, flags = {}) => ({
  name, type: stringType, required: false, optional: false, computed: false,
  sensitive: false, writeOnly: false, ...flags,
});
const block = (attributes, nestedBlocks = []) => ({
  attributes: new Map(attributes.map((item) => [item.name, item])),
  nestedBlocks: new Map(nestedBlocks), valueType: dynamicType, version: 0,
});
const obj = (values) => objectValue(new Map(Object.entries(values)));
const str = stringValue;
const nil = () => ({ ...nullValue(), type: stringType });
const field = (value, name) => value.value.get(name);
const item = (name, id = nil()) => obj({ name: str(name), id });
const child = block([attr('name', { required: true }), attr('id', { computed: true })]);
const nested = (name, mode) => [name, { name, mode, schema: child, minItems: 0, maxItems: 0 }];

test('computed attributes retain prior values only when configuration is null', () => {
  const schema = block([attr('id', { computed: true }), attr('name', { required: true }),
    attr('default', { optional: true, computed: true }), attr('note', { optional: true })]);
  const prior = obj({ id: str('id'), name: str('old'), default: str('generated'), note: str('old note') });
  const config = obj({ id: nil(), name: str('new'), default: unknownValue(stringType), note: nil() });
  const result = proposeProviderState(schema, prior, config);
  assert.equal(field(result, 'id').value, 'id');
  assert.equal(field(result, 'name').value, 'new');
  assert.equal(field(result, 'default').state, 'unknown');
  assert.equal(field(result, 'note').state, 'null');
  assert.equal(field(proposeProviderState(schema, nullValue(), config), 'id').state, 'null');
});

test('nested blocks correlate lists, maps and sets with prior values', () => {
  const schema = block([], [nested('single', 'single'), nested('list', 'list'),
    nested('map', 'map'), nested('set', 'set')]);
  const prior = obj({
    single: item('one', str('single-id')),
    list: listValue([item('one', str('list-id'))]),
    map: mapValue(new Map([['one', item('one', str('map-id'))]])),
    set: setValue([item('one', str('z-id')), item('two', str('a-id'))]),
  });
  const config = obj({
    single: item('one'),
    list: listValue([item('one'), item('new')]),
    map: mapValue(new Map([['one', item('one')], ['new', item('new')]])),
    set: setValue([item('two'), item('new'), item('one')]),
  });
  const result = proposeProviderState(schema, prior, config);
  assert.equal(field(field(result, 'single'), 'id').value, 'single-id');
  assert.equal(field(field(result, 'list').value[0], 'id').value, 'list-id');
  assert.equal(field(field(result, 'list').value[1], 'id').state, 'null');
  assert.equal(field(field(result, 'map').value.get('one'), 'id').value, 'map-id');
  assert.equal(field(field(result, 'map').value.get('new'), 'id').state, 'null');
  const byName = new Map(field(result, 'set').value.map((value) => [field(value, 'name').value, field(value, 'id')]));
  assert.equal(byName.get('one').value, 'z-id');
  assert.equal(byName.get('two').value, 'a-id');
  assert.equal(byName.get('new').state, 'null');
});

test('nested attributes merge computed children and clear removed configured values', () => {
  const attributes = new Map([['name', attr('name', { optional: true })], ['id', attr('id', { computed: true })]]);
  const nestedAttr = attr('settings', {
    optional: true, computed: true, type: dynamicType, nestedMode: 'single', nestedAttributes: attributes,
  });
  const schema = block([nestedAttr]);
  const prior = obj({ settings: obj({ name: str('configured'), id: str('id') }) });
  const removed = proposeProviderState(schema, prior, obj({ settings: nullValue() }));
  assert.equal(field(removed, 'settings').state, 'null');
  const changed = proposeProviderState(schema, prior, obj({ settings: obj({ name: str('new'), id: nil() }) }));
  assert.equal(field(field(changed, 'settings'), 'id').value, 'id');
  const computedOnly = obj({ settings: obj({ name: nil(), id: str('generated') }) });
  assert.equal(field(field(proposeProviderState(schema, computedOnly, obj({ settings: nullValue() })), 'settings'), 'id').value, 'generated');
});

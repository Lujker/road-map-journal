import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const source = readFileSync(new URL('./index.mjs', import.meta.url), 'utf8');

test('localPreference is registered and routed with local actions', () => {
  assert.match(source, /const localActions=\[[^\]]*'localPlan'[^\]]*'localPreference'/);
  assert.match(source, /const directActions=\[\.\.\.localActions,/);
  assert.match(source, /enum: \['paths','prepare',\.\.\.\(direct \? directActions : \[\]\)/);
  assert.match(source, /direct && directActions\.includes\(args\.action\)/);
  assert.match(source, /if \(localActions\.includes\(args\.action\)\) \{\s*if \(!globalAccess\(db,owner\) \|\| assignmentKey \|\| !ctx\.runId \|\| !ctx\.sessionKey\) throw Error\(\);\s*result=localControl\(db,config,owner,args,key\);/);
  const readOnly = source.match(/const readOnly = \[([^\]]+)\]/)?.[1];
  assert.ok(readOnly);
  assert.match(readOnly, /'localStatus'/);
  assert.doesNotMatch(readOnly, /'localPreference'/);
});

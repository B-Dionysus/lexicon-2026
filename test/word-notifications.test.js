const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { SESClient } = require('@aws-sdk/client-ses');
const handler = require('../src/handler');
const { createDataAccess } = require('../src/lib/dataAccess');
const { wordEmail } = require('../src/lib/email');

// Default to no game-specific researcher rows; tests that need one override these.
Object.assign(handler.__test__.dataAccess, { getResearcher: async () => null, getResearchersByGame: async () => [], saveResearcher: async () => {} });

const access = handler.__test__.dataAccess;
const headers = { Authorization: `Bearer ${jwt.sign({ user_name: 'writer' }, process.env.JWT_SECRET || 'dev-secret')}` };

function assertBoxedBody(body) {
  const textLines = body.Text.Data.split('\n');
  assert.ok(textLines.length >= 3);
  assert.ok(textLines.every((line) => line.length === 40));
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };
  const htmlText = body.Html.Data.replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt|quot|#39);/g, (_, name) => entities[name]);
  const htmlLines = htmlText.split('\n');
  assert.ok(htmlLines.every((line) => line.length === 40));
  assert.equal(htmlLines[0], textLines[0]);
  assert.equal(htmlLines.at(-1), textLines.at(-1));
}

test('word email uses requested copy, escaped linked names and game-specific URLs', async (t) => {
  const previous = { email: process.env.EMAIL_FROM, site: process.env.SITE_URL };
  process.env.EMAIL_FROM = 'sender@example.com';
  process.env.SITE_URL = 'https://example.test';
  t.after(() => {
    if (previous.email === undefined) delete process.env.EMAIL_FROM; else process.env.EMAIL_FROM = previous.email;
    if (previous.site === undefined) delete process.env.SITE_URL; else process.env.SITE_URL = previous.site;
  });
  const send = t.mock.method(SESClient.prototype, 'send', async () => ({}));
  await wordEmail.send('reader@example.com', 'Example', 'Ada & Co', { word_id: 'word 1', game_id: 'a&b', user_name: 'writer & co', word: '<word>' });
  const email = send.mock.calls[0].arguments[0].input;
  assert.deepEqual(email.Destination.ToAddresses, ['reader@example.com']);
  assert.equal(email.Message.Subject.Data, '[Lexicon] Example Ada & Co has added a new word to the lexicon!');
  assertBoxedBody(email.Message.Body);
  assert.match(email.Message.Body.Html.Data, /href="https:\/\/example\.test\/defined-word\.html\?word_id=word\+1&amp;game_id=a%26b"/);
  assert.match(email.Message.Body.Html.Data, /href="https:\/\/example\.test\/profile\.html\?user_name=writer\+%26\+co&amp;game_id=a%26b"/);
  assert.match(email.Message.Body.Text.Data, /Good news!/);
});

test('recipient scan selects only opted-in profiles for the specified game across pages', async () => {
  const calls = [];
  const db = { scan: (params) => ({ promise: async () => {
    calls.push(params);
    return calls.length === 1 ? { Items: [{ user_name: 'one', email: 'one@example.com' }], LastEvaluatedKey: { user_name: 'one' } } : { Items: [{ user_name: 'x', email: '' }, { user_name: 'two', email: 'two@example.com' }] };
  } }), query: () => ({ promise: async () => ({ Items: [] }) }) };
  const data = createDataAccess({ dynamodb: db, tables: { profiles: 'profiles', researchers: 'researchers' } });
  assert.deepEqual((await data.listWordRecipients('game')).map((profile) => profile.email), ['one@example.com', 'two@example.com']);
  assert.equal(calls[0].ExpressionAttributeNames['#preference'], 'notify_word_created');
  assert.equal(calls[0].ExpressionAttributeValues[':gameId'], 'game');
  assert.equal(calls[0].ExpressionAttributeValues[':enabled'], true);
  assert.deepEqual(calls[1].ExclusiveStartKey, { user_name: 'one' });
});

test('new word sends once per opted-in recipient after saving and warns on partial failure', async (t) => {
  let saved = false;
  t.mock.method(access, 'listWordsByName', async () => []);
  t.mock.method(access, 'createWordWithRelated', async () => { saved = true; });
  t.mock.method(access, 'touchCacheSignal', async () => {});
  t.mock.method(access, 'listWordRecipients', async (gameId) => {
    assert.equal(gameId, 'game');
    assert.equal(saved, true);
    return [{ email: 'one@example.com' }, { email: 'two@example.com' }];
  });
  t.mock.method(access, 'getGame', async () => ({ name: 'Example' }));
  t.mock.method(access, 'getProfile', async () => ({ researcher_name: 'Ada' }));
  const send = t.mock.method(wordEmail, 'send', async (address) => {
    if (address === 'two@example.com') throw new Error('SES unavailable');
  });
  const response = await handler.handleCreateWord({ headers, body: JSON.stringify({ game_id: 'game', word: 'Alpha', definition: 'A definition', new_word_1: 'beta' }) });
  const result = JSON.parse(response.body);
  assert.equal(response.statusCode, 200);
  assert.equal(result.word.word, 'alpha');
  assert.match(result.warning, /1 notification email/);
  assert.equal(send.mock.calls.length, 2);
  assert.equal(send.mock.calls[0].arguments[1], 'Example');
  assert.equal(send.mock.calls[0].arguments[2], 'Ada');
  assert.equal(send.mock.calls[0].arguments[3].word_id, result.word.word_id);
});

test('concurrent first definitions notify once; later edits do not notify', async (t) => {
  let stored = { word_id: 'id', game_id: 'game', word: 'alpha', user_name: 'writer', definition: '' };
  t.mock.method(access, 'getWord', async () => ({ ...stored }));
  t.mock.method(access, 'updateWord', async (_id, updates, options) => {
    if (options && stored.definition !== options.expectedDefinition) {
      const error = new Error('stale'); error.name = 'ConditionalCheckFailedException'; throw error;
    }
    stored = { ...stored, ...updates };
    return { ...stored };
  });
  t.mock.method(access, 'touchCacheSignal', async () => {});
  t.mock.method(access, 'listWordRecipients', async () => [{ email: 'reader@example.com' }]);
  t.mock.method(access, 'getGame', async () => ({ name: 'Example' }));
  t.mock.method(access, 'getProfile', async () => ({ researcher_name: 'Ada' }));
  const send = t.mock.method(wordEmail, 'send', async () => {});
  const request = () => handler.handleCreateWord({ headers, body: JSON.stringify({ word_id: 'id', word: 'alpha', definition: 'First definition' }) });
  assert.deepEqual((await Promise.all([request(), request()])).map((response) => response.statusCode), [200, 200]);
  assert.equal(send.mock.calls.length, 1);
  await handler.handleUpdateWord({ headers, pathParameters: { word_id: 'id' }, body: JSON.stringify({ definition: 'Edited definition' }) });
  assert.equal(send.mock.calls.length, 1);
});

test('notification preparation failure warns without undoing the word', async (t) => {
  t.mock.method(access, 'listWordsByName', async () => []);
  let saved = false;
  t.mock.method(access, 'createWordWithRelated', async () => { saved = true; });
  t.mock.method(access, 'touchCacheSignal', async () => {});
  t.mock.method(access, 'listWordRecipients', async () => { throw new Error('Database unavailable'); });
  const result = await handler.handleCreateWord({ headers, body: JSON.stringify({ game_id: 'game', word: 'alpha', definition: 'Definition' }) });
  assert.equal(result.statusCode, 200);
  assert.equal(saved, true);
  assert.match(JSON.parse(result.body).warning, /notification emails could not be sent/);
});

test('first-definition conditional update compares the original definition', async () => {
  let request;
  const db = { update: (params) => ({ promise: async () => { request = params; return {}; } }) };
  const data = createDataAccess({ dynamodb: db, tables: { words: 'words' } });
  await data.updateWord('id', { definition: 'Definition' }, { expectedDefinition: '' });
  assert.match(request.ConditionExpression, /#definition = :previousDefinition/);
  assert.equal(request.ExpressionAttributeValues[':previousDefinition'], '');
  await data.updateWord('id', { definition: 'Definition' }, { expectedDefinition: undefined });
  assert.match(request.ConditionExpression, /attribute_not_exists\(#definition\)/);
});

test('a different player defines a suggestion and introduces two more words', async (t) => {
  const suggestion = { word_id: 'id', game_id: 'game', word: 'alpha', user_name: 'suggester', previous_word_id: 'parent', definition: '' };
  t.mock.method(access, 'getWord', async () => ({ ...suggestion }));
  t.mock.method(access, 'listWordsByName', async () => []);
  t.mock.method(access, 'touchCacheSignal', async () => {});
  t.mock.method(access, 'listWordRecipients', async () => [{ email: 'reader@example.com' }]);
  t.mock.method(access, 'getGame', async () => ({ name: 'Example' }));
  t.mock.method(access, 'getProfile', async (name) => {
    assert.equal(name, 'writer');
    return { researcher_name: 'Writer' };
  });
  const send = t.mock.method(wordEmail, 'send', async () => {});
  const save = t.mock.method(access, 'defineWordWithRelated', async (existing, updates, related, claims) => {
    assert.equal(existing.word_id, 'id');
    assert.equal(updates.user_name, 'writer');
    assert.deepEqual(related.map((item) => item.word), ['beta', 'gamma']);
    assert.ok(related.every((item) => item.user_name === 'writer' && item.previous_word_id === 'id'));
    assert.equal(updates.new_word_1_id, related[0].word_id);
    assert.equal(updates.new_word_2_id, related[1].word_id);
    assert.equal(claims.length, 2);
    return { ...existing, ...updates };
  });
  const request = (authHeaders) => handler.handleCreateWord({ headers: authHeaders, body: JSON.stringify({
    word_id: 'id', word: 'alpha', definition: 'A definition', new_word_1: 'Beta', new_word_2: 'Gamma'
  }) });
  const suggesterHeaders = { Authorization: `Bearer ${jwt.sign({ user_name: 'suggester' }, process.env.JWT_SECRET || 'dev-secret')}` };
  assert.equal((await request(suggesterHeaders)).statusCode, 403);
  assert.equal(save.mock.calls.length, 0);
  const response = await request(headers);
  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).word.user_name, 'writer');
  assert.equal(send.mock.calls[0].arguments[2], 'Writer');
  assert.equal(send.mock.calls[0].arguments[3].user_name, 'writer');
});

test('competing definers cannot overwrite the winning definition', async (t) => {
  let stored = { word_id: 'id', game_id: 'game', word: 'alpha', user_name: 'suggester', previous_word_id: 'parent', definition: '' };
  t.mock.method(access, 'getWord', async () => ({ ...stored }));
  t.mock.method(access, 'updateWord', async (_id, updates, options) => {
    if (stored.definition !== options.expectedDefinition) {
      const error = new Error('stale'); error.name = 'ConditionalCheckFailedException'; throw error;
    }
    stored = { ...stored, ...updates };
    return { ...stored };
  });
  t.mock.method(access, 'touchCacheSignal', async () => {});
  t.mock.method(access, 'listWordRecipients', async () => []);
  const other = { Authorization: `Bearer ${jwt.sign({ user_name: 'other' }, process.env.JWT_SECRET || 'dev-secret')}` };
  const request = (authHeaders, definition) => handler.handleCreateWord({
    headers: authHeaders, body: JSON.stringify({ word_id: 'id', word: 'alpha', definition })
  });
  const responses = await Promise.all([request(headers, 'First'), request(other, 'Second')]);
  assert.deepEqual(responses.map((response) => response.statusCode), [200, 409]);
  assert.equal(stored.user_name, 'writer');
  assert.equal(stored.definition, 'First');
  assert.equal((await request(other, 'Overwrite')).statusCode, 403);
});

test('first definition and related words share a conditional transaction', async () => {
  let request;
  const db = { transactWrite: (params) => ({ promise: async () => { request = params; } }) };
  const data = createDataAccess({ dynamodb: db, tables: { words: 'words' } });
  const existing = { word_id: 'parent', definition: '' };
  const updates = { definition: 'Meaning', user_name: 'writer', new_word_1: 'beta', new_word_1_id: 'child' };
  await data.defineWordWithRelated(existing, updates, [{ word_id: 'child', word: 'beta' }], [
    { targetWordId: 'child', item: { word_id: 'claim' } }
  ]);
  assert.match(request.TransactItems[0].Update.ConditionExpression, /#definition = :previousDefinition/);
  assert.equal(request.TransactItems[0].Update.ExpressionAttributeValues[':user_name'], 'writer');
  assert.equal(request.TransactItems[1].Put.Item.word_id, 'claim');
  assert.equal(request.TransactItems[2].Put.Item.word_id, 'child');
});

test('duplicate suggestions do not claim or partially define the word', async (t) => {
  const suggestion = { word_id: 'id', game_id: 'game', word: 'alpha', user_name: 'suggester', previous_word_id: 'parent', definition: '' };
  t.mock.method(access, 'getWord', async () => suggestion);
  t.mock.method(access, 'listWordsByName', async (_game, name) => name === 'beta' ? [{ word_id: 'taken' }] : []);
  const save = t.mock.method(access, 'defineWordWithRelated', async () => { throw new Error('unexpected write'); });
  const response = await handler.handleCreateWord({ headers, body: JSON.stringify({
    word_id: 'id', word: 'alpha', definition: 'Meaning', new_word_1: 'beta'
  }) });
  assert.equal(response.statusCode, 409);
  assert.equal(save.mock.calls.length, 0);
});

test('profiles exclude unclaimed suggestions but include completed words', async (t) => {
  t.mock.method(access, 'getProfile', async () => ({ user_name: 'writer', researcher_name: 'Writer' }));
  t.mock.method(access, 'listWordsByUserNameAndGame', async () => [
    { word: 'suggestion', user_name: 'writer', previous_word_id: 'parent', definition: '' },
    { word: 'authored', user_name: 'writer', previous_word_id: 'parent', definition: 'Meaning' }
  ]);
  const response = await handler.handleGetProfile({ pathParameters: { user_name: 'writer' }, queryStringParameters: { game_id: 'game' } });
  assert.deepEqual(JSON.parse(response.body).words.map((word) => word.word), ['authored']);
});

test('mock API lets a different player define suggested words and credits them', async (t) => {
  const app = require('../src/mockApi');
  app.locals.profiles.push(
    { user_name: 'writer', researcher_name: 'Writer' },
    { user_name: 'other', researcher_name: 'Other' }
  );
  t.after(() => {
    for (const name of ['writer', 'other']) {
      const index = app.locals.profiles.findIndex((profile) => profile.user_name === name);
      if (index !== -1) app.locals.profiles.splice(index, 1);
    }
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const post = (authHeaders, body) => fetch(`${base}/words`, {
    method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ game_id: 'local', ...body })
  });
  const initial = await (await post(headers, { word: 'mock-parent', definition: 'Parent', new_word_1: 'mock-child' })).json();
  const definition = { word_id: initial.word.new_word_1_id, word: 'mock-child', definition: 'Child', new_word_1: 'mock-grandchild' };
  const before = await (await fetch(`${base}/profiles/writer?game_id=local`)).json();
  assert.ok(!before.words.some((word) => word.word === 'mock-child'));
  assert.equal((await post(headers, definition)).status, 403);
  const other = { Authorization: `Bearer ${jwt.sign({ user_name: 'other' }, process.env.JWT_SECRET || 'dev-secret')}` };
  const response = await post(other, definition);
  assert.equal(response.status, 200);
  const completed = await response.json();
  assert.equal(completed.word.user_name, 'other');
  const after = await (await fetch(`${base}/profiles/other?game_id=local`)).json();
  assert.ok(after.words.some((word) => word.word === 'mock-child'));
  const grandchild = await (await fetch(`${base}/words/${completed.word.new_word_1_id}`)).json();
  assert.equal(grandchild.word.word, 'mock-grandchild');
  assert.equal(grandchild.word.user_name, 'other');
  assert.equal((await post(headers, { ...definition, definition: 'Overwrite' })).status, 403);
});

test('mock API warns only for opted-in recipients in the word game', async (t) => {
  const app = require('../src/mockApi');
  app.locals.profiles.push(
    { user_name: 'other-game', game_id: 'default', email: 'other@example.com', notify_word_created: true },
    { user_name: 'round-only', game_id: 'local', email: 'round@example.com', notify_round_complete: true }
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
  t.after(() => {
    for (const name of ['other-game', 'round-only', 'reader']) {
      const index = app.locals.profiles.findIndex((profile) => profile.user_name === name);
      if (index !== -1) app.locals.profiles.splice(index, 1);
    }
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const post = async (data) => (await fetch(`${base}/words`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ game_id: 'local', ...data })
  })).json();
  const first = await post({ word: 'alpha', definition: 'One' });
  assert.equal(first.warning, undefined);
  app.locals.profiles.push({ user_name: 'reader', game_id: 'local', email: 'reader@example.com', notify_word_created: true });
  const second = await post({ word: 'beta', definition: 'Two' });
  assert.match(second.warning, /does not send word notifications/);
  const edit = await post({ word_id: second.word.word_id, word: 'beta', definition: 'Edited' });
  assert.equal(edit.warning, undefined);
  const placeholder = await post({ word: 'gamma', definition: '' });
  assert.equal(placeholder.warning, undefined);
  const defined = await post({ word_id: placeholder.word.word_id, word: 'gamma', definition: 'Defined' });
  assert.match(defined.warning, /does not send word notifications/);
});

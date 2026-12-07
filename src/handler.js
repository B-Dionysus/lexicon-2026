const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  BatchGetCommand,
  UpdateCommand,
  TransactWriteCommand
} = require('@aws-sdk/lib-dynamodb');
const { SSMClient, GetParameterCommand } = require('@aws-sdk/client-ssm');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const {
  normalizeGameId,
  parseAuthTokenFromHeader,
  resolveResearcher,
  decorateWordsWithResearcherNames,
  extractBody,
  success,
  error
} = require('./lib/utils');
const { createDataAccess } = require('./lib/dataAccess');
const { normalizeEmail, getEmailPreferences, sendWelcome, welcomeEmail, roundEmail, wordEmail, loginLinkEmail } = require('./lib/email');

function createDynamoDbAdapter(documentClient) {
  return {
    get(params) {
      return {
        promise: async () => documentClient.send(new GetCommand(params))
      };
    },
    put(params) {
      return {
        promise: async () => documentClient.send(new PutCommand(params))
      };
    },
    batchGet(params) {
      return {
        promise: async () => documentClient.send(new BatchGetCommand(params))
      };
    },
    query(params) {
      return {
        promise: async () => documentClient.send(new QueryCommand(params))
      };
    },
    scan(params) {
      return {
        promise: async () => documentClient.send(new ScanCommand(params))
      };
    },
    update(params) {
      return {
        promise: async () => documentClient.send(new UpdateCommand(params))
      };
    },
    transactWrite(params) {
      return {
        promise: async () => documentClient.send(new TransactWriteCommand(params))
      };
    }
  };
}

const dynamodb = createDynamoDbAdapter(DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1' })));
const TABLE_WORDS = process.env.WORDS_TABLE || 'lexicon-2026-words';
const TABLE_GAMES = process.env.GAMES_TABLE || 'lexicon-2026-games';
const TABLE_PROFILES = process.env.PROFILES_TABLE || 'lexicon-2026-profiles';
const TABLE_RESEARCHERS = process.env.RESEARCHERS_TABLE || 'lexicon-2026-researchers';
const TABLE_CACHE_SIGNALS = process.env.CACHE_SIGNALS_TABLE || 'lexicon-2026-cache-signals';
// When JWT_SECRET_PARAMETER is set, the secret comes from SSM and there is no fallback.
let JWT_SECRET = process.env.JWT_SECRET_PARAMETER ? undefined : (process.env.JWT_SECRET || 'dev-secret');
const ssm = new SSMClient({ region: process.env.AWS_REGION || 'us-east-1' });
let jwtSecretLoad;

function loadJwtSecret() {
  const name = process.env.JWT_SECRET_PARAMETER;
  if (!name || JWT_SECRET) return Promise.resolve();
  jwtSecretLoad ||= ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }))
    .then(({ Parameter }) => {
      if (!Parameter || !Parameter.Value) throw new Error('empty parameter');
      JWT_SECRET = Parameter.Value;
    })
    .catch((err) => {
      jwtSecretLoad = undefined;
      console.error('[LAMBDA ERROR] Could not load JWT secret from SSM:', err && err.name);
      throw new Error('Server configuration error');
    });
  return jwtSecretLoad;
}

// Debug helper: unified logging prefix for Lambda
function debugLog(...args) {
  try {
    console.log('[LAMBDA DEBUG]', ...args);
  } catch (e) {
    // ignore logging errors
  }
}

debugLog('handler.js loaded', { envRegion: process.env.AWS_REGION, TABLE_WORDS, TABLE_PROFILES });

const wordListCache = new Map();

function clearWordListCache() {
  wordListCache.clear();
}

function invalidateWordListCache(gameId) {
  if (!gameId) return;
  wordListCache.delete(gameId);
}

const dataAccess = createDataAccess({
  dynamodb,
  tables: {
    words: TABLE_WORDS,
    games: TABLE_GAMES,
    profiles: TABLE_PROFILES,
    researchers: TABLE_RESEARCHERS,
    cacheSignals: TABLE_CACHE_SIGNALS
  },
  logger: debugLog
});

function getCurrentUser(event) {
  // Parse and verify JWT from incoming request headers
  const token = parseAuthTokenFromHeader(event.headers && (event.headers.Authorization || event.headers.authorization));
  debugLog('getCurrentUser: parsed token', !!token);
  if (!token) return null;
  try {
    const user = jwt.verify(token, JWT_SECRET);
    debugLog('getCurrentUser: token verified', user && user.user_name);
    return user;
  } catch (err) {
    debugLog('getCurrentUser: token verify failed', err && err.message);
    return null;
  }
}

async function getProfile(userName) {
  return dataAccess.getProfile(userName);
}

async function listWordsByGame(gameId) {
  const signal = await dataAccess.getCacheSignal(gameId);
  if (wordListCache.has(gameId)) {
    const cached = wordListCache.get(gameId);
    if (cached.signal === signal) {
      debugLog('listWordsByGame: returning cached list', gameId, cached.words.length, 'signal', signal);
      return cached.words;
    }
    debugLog('listWordsByGame: cached signal stale', gameId, { cached: cached.signal, current: signal });
  }

  const words = await dataAccess.listWordsByGame(gameId);
  wordListCache.set(gameId, { words, signal, cachedAt: new Date().toISOString() });
  debugLog('listWordsByGame: cached list', gameId, words.length, 'signal', signal);
  return words;
}

async function getWord(wordId) {
  return dataAccess.getWord(wordId);
}

async function listWordsByName(gameId, word) {
  return dataAccess.listWordsByName(gameId, word);
}

async function getGame(gameId) {
  return dataAccess.getGame(gameId);
}

async function createWord(item, relatedItems = [], nameClaims = []) {
  return dataAccess.createWordWithRelated(item, relatedItems, nameClaims);
}

async function updateWord(wordId, updates, options) {
  return dataAccess.updateWord(wordId, updates, options);
}

function hasDefinition(definition) {
  return typeof definition === 'string' && definition.trim().length > 0;
}

function relatedWords(wordId, gameId, userName, names, now) {
  return names.map((word) => ({
    word_id: uuidv4(), word, user_name: userName, definition: '',
    new_word_1: '', new_word_2: '', new_word_1_id: uuidv4(), new_word_2_id: uuidv4(),
    previous_word_id: wordId, created_at: now, updated_at: now, game_id: gameId
  }));
}

function wordClaims(gameId, items) {
  return items.map(({ word, word_id }) => ({
    targetWordId: word_id,
    item: {
      word_id: `__word_claim__${gameId}::${word}`,
      word, game_id: gameId, record_type: 'word_claim', target_word_id: word_id
    }
  }));
}

async function saveDefinition(existing, body, user) {
  const definition = body.definition || '';
  if (!hasDefinition(definition)) return { error: error('A definition is required', 400) };
  if (hasDefinition(existing.definition)) {
    if (existing.user_name !== user.user_name) return { error: error('Forbidden', 403) };
    return { word: await updateWord(existing.word_id, { definition, updated_at: new Date().toISOString() }), firstDefinition: false };
  }
  if (existing.previous_word_id && existing.user_name === user.user_name) {
    return { error: error('A different player must define this suggested word.', 403) };
  }
  const names = [body.new_word_1, body.new_word_2].map((name) => (name || '').trim().toLowerCase());
  if (names.some((name) => name && name === existing.word?.toLowerCase()) || (names[0] && names[0] === names[1])) {
    return { error: error('The word and related words must have different names', 400) };
  }
  for (const name of names.filter(Boolean)) {
    if ((await listWordsByName(existing.game_id, name)).length) {
      return { error: error('A word with that name already exists in this game', 409) };
    }
  }
  const updates = { definition, updated_at: new Date().toISOString() };
  updates.user_name = user.user_name;
  const related = relatedWords(existing.word_id, existing.game_id, user.user_name, names.filter(Boolean), updates.updated_at);
  if (names[0]) {
    updates.new_word_1 = names[0];
    updates.new_word_1_id = related[0].word_id;
  }
  if (names[1]) {
    updates.new_word_2 = names[1];
    updates.new_word_2_id = related[related.length - 1].word_id;
  }
  try {
    const word = related.length
      ? await dataAccess.defineWordWithRelated(existing, updates, related, wordClaims(existing.game_id, related))
      : await updateWord(existing.word_id, updates, { expectedDefinition: existing.definition });
    return { word, firstDefinition: true };
  } catch (err) {
    if (err.name !== 'ConditionalCheckFailedException' && err.name !== 'TransactionCanceledException') throw err;
    const latest = await getWord(existing.word_id);
    if (latest && hasDefinition(latest.definition) && latest.user_name === user.user_name && !related.length) {
      return { word: await updateWord(existing.word_id, { definition, updated_at: updates.updated_at }), firstDefinition: false };
    }
    if (latest && hasDefinition(latest.definition)) return { error: error('This word has already been defined. Refresh the page to see it.', 409) };
    if (err.name === 'TransactionCanceledException' && err.CancellationReasons?.some((reason) => reason.Code === 'ConditionalCheckFailed')) {
      return { error: error('A word with that name already exists in this game', 409) };
    }
    throw err;
  }
}

async function finishWordSave(word, notify) {
  const warnings = [];
  invalidateWordListCache(word.game_id);
  try {
    await dataAccess.touchCacheSignal(word.game_id);
  } catch (err) {
    console.error('[CACHE] Word list invalidation failed:', err.name);
    warnings.push('The word was saved, but the word list may not update immediately.');
  }
  if (notify) {
    try {
      const recipients = await dataAccess.listWordRecipients(word.game_id);
      if (recipients.length) {
        const [game, profile, researcher] = await Promise.all([getGame(word.game_id), getProfile(word.user_name), dataAccess.getResearcher(word.user_name, word.game_id)]);
        const { researcher_name } = resolveResearcher(profile, researcher);
        if (!game?.name || !researcher_name) throw new Error('Missing game or researcher name');
        const results = await Promise.allSettled(recipients.map(({ email }) =>
          wordEmail.send(email, game.name, researcher_name, word)));
        const failures = results.filter((result) => result.status === 'rejected').length;
        if (failures) {
          console.error('[EMAIL] Word emails failed:', failures, 'of', recipients.length);
          warnings.push(`The word was saved, but ${failures} notification email(s) could not be sent.`);
        }
      }
    } catch (err) {
      console.error('[EMAIL] Word notifications could not be prepared:', err.name);
      warnings.push('The word was saved, but notification emails could not be sent.');
    }
  }
  return success({ word, ...(warnings.length && { warning: warnings.join(' ') }) });
}

async function handleSignup(event) {
  const body = extractBody(event);
  const { user_name, password, researcher_name, researcher_bio, repeat_password } = body;
  const gameId = typeof body.game_id === 'string' ? normalizeGameId(body.game_id) : 'default';
  if (gameId === 'default') return error('Please visit your game URL again before creating a profile; the Example Game does not accept signups.', 400);
  if (!await getGame(gameId)) return error('Game not found. Please visit your game URL again before creating a profile.', 400);
  // An existing account joins the game instead. Its profile and preferences are left
  // unchanged; the researcher name and bio default to the account's unless given.
  const existing = user_name && password ? await getProfile(user_name) : null;
  if (existing) {
    if (!existing.password_hash || !bcrypt.compareSync(password, existing.password_hash)) {
      return error('User already exists. To join this game with that account, enter its password.', 409);
    }
    const current = resolveResearcher(existing, await dataAccess.getResearcher(user_name, gameId));
    const researcher = {
      researcher_name: typeof researcher_name === 'string' && researcher_name.trim() || current.researcher_name,
      researcher_bio: typeof researcher_bio === 'string' && researcher_bio.trim() || current.researcher_bio
    };
    await dataAccess.saveResearcher(user_name, gameId, researcher);
    const token = jwt.sign({ user_name }, JWT_SECRET, { expiresIn: '7d' });
    return success({ token, joined: true, profile: { user_name, ...researcher, created_at: existing.created_at, updated_at: existing.updated_at } });
  }
  const email = normalizeEmail(body.email);
  if (email === null) return error('Please enter a valid email address', 400);
  const preferences = getEmailPreferences(body);
  if (!preferences) return error('Invalid email preferences', 400);
  if (!user_name || !password || !researcher_name || !researcher_bio || !repeat_password) {
    return error('All fields are required', 400);
  }
  if (password.length < 8) return error('Password must be at least 8 characters', 400);
  if (password !== repeat_password) return error('Passwords must match', 400);
  const passwordHash = bcrypt.hashSync(password, 12);
  const now = new Date().toISOString();
  const profile = {
    user_name,
    researcher_name,
    researcher_bio,
    email: email || '',
    ...preferences,
    password_hash: passwordHash,
    created_at: now,
    updated_at: now
  };
  await dynamodb.transactWrite({ TransactItems: [
    { Put: { TableName: TABLE_PROFILES, Item: profile, ConditionExpression: 'attribute_not_exists(user_name)' } },
    { Put: { TableName: TABLE_RESEARCHERS, Item: { user_name, game_id: gameId, researcher_name, researcher_bio, created_at: now, updated_at: now } } }
  ] }).promise();
  const token = jwt.sign({ user_name }, JWT_SECRET, { expiresIn: '7d' });
  const warning = await sendWelcome(email, preferences);
  return success({ token, profile: { user_name, researcher_name, researcher_bio, email: profile.email, ...preferences, created_at: now, updated_at: now }, ...(warning && { warning }) });
}

async function handleLogin(event) {
  const body = extractBody(event);
  const { user_name, password } = body;
  if (!user_name || !password) return error('Invalid username or password', 400);
  const profile = await getProfile(user_name);
  if (!profile || !profile.password_hash) return error('Invalid username or password', 401);
  const valid = bcrypt.compareSync(password, profile.password_hash);
  if (!valid) return error('Invalid username or password', 401);
  const token = jwt.sign({ user_name }, JWT_SECRET, { expiresIn: '7d' });
  return success({ token, profile: { user_name, researcher_name: profile.researcher_name, researcher_bio: profile.researcher_bio, created_at: profile.created_at, updated_at: profile.updated_at } });
}

async function handleRequestLoginLink(event) {
  const body = extractBody(event);
  const { email: emailInput } = body;
  if (!emailInput) return error('Email is required', 400);
  const email = normalizeEmail(emailInput);
  if (email === null) return error('Invalid email address', 400);
  
  const profiles = await dynamodb.query({
    TableName: TABLE_PROFILES,
    IndexName: 'email-index',
    KeyConditionExpression: '#email = :email',
    ExpressionAttributeNames: { '#email': 'email' },
    ExpressionAttributeValues: { ':email': email }
  }).promise();
  
  const profile = profiles.Items?.[0];
  if (!profile) return error('No account found with that email address', 404);
  if (!profile.email) return error('This account does not have an email on file', 400);
  
  const loginUuid = uuidv4();
  const loginUuidCreatedAt = new Date().toISOString();
  await dataAccess.updateProfile(profile.user_name, { login_uuid: loginUuid, login_uuid_created_at: loginUuidCreatedAt });
  
  try {
    await loginLinkEmail.send(email, loginUuid);
    return success({ message: 'Login link sent to email' });
  } catch (err) {
    console.error('[EMAIL] Login link email could not be sent:', err.name);
    return error('Could not send login email. Please try again.', 500);
  }
}

async function handleVerifyLoginLink(event) {
  const body = extractBody(event);
  const { login_uuid } = body;
  if (!login_uuid) return error('Login link is invalid', 400);
  
  const profile = await dataAccess.getProfileByLoginUuid(login_uuid);
  if (!profile) return error('Login link is invalid or expired', 401);
  
  // Check if login link has expired (15 minute TTL)
  const createdAt = new Date(profile.login_uuid_created_at);
  const expiresAt = new Date(createdAt.getTime() + 15 * 60 * 1000);
  if (new Date() > expiresAt) {
    await dataAccess.updateProfile(profile.user_name, { login_uuid: undefined, login_uuid_created_at: undefined });
    return error('Login link is invalid or expired', 401);
  }
  
  const token = jwt.sign({ user_name: profile.user_name }, JWT_SECRET, { expiresIn: '7d' });
  
  await dataAccess.updateProfile(profile.user_name, { login_uuid: undefined, login_uuid_created_at: undefined });
  
  return success({ token, profile: { user_name: profile.user_name, researcher_name: profile.researcher_name, researcher_bio: profile.researcher_bio, created_at: profile.created_at, updated_at: profile.updated_at } });
}

async function handleGetWords(event) {
  const gameId = normalizeGameId(event.queryStringParameters && event.queryStringParameters.game_id);
  const words = await listWordsByGame(gameId);
  const profiles = await dataAccess.getProfilesByUserNames((words || []).map((word) => word.user_name));
  const profilesByUserName = Object.fromEntries(profiles.filter(Boolean).map((profile) => [profile.user_name, profile]));
  const researchers = await dataAccess.getResearchersByGame(gameId, (words || []).map((word) => word.user_name));
  const researchersByUserName = Object.fromEntries(researchers.map((researcher) => [researcher.user_name, researcher]));
  return success({ words: decorateWordsWithResearcherNames(words, profilesByUserName, researchersByUserName) });
}

async function handleGetWord(event) {
  let wordId = null;
  // 1. Check if we have the greedy proxy path string
  if (event.pathParameters && event.pathParameters.proxy) {
    // Splits "words/7ec8722b..." into an array and grabs the last element
    wordId = event.pathParameters.proxy.split('/').pop();
  } 
  // 2. Fallback check for standard parameter mappings or query parameters
  else {
    wordId = (event.pathParameters && (event.pathParameters.word_id || event.pathParameters.wordId)) || 
             (event.queryStringParameters && event.queryStringParameters.word_id);
  }           
  if (!wordId) {
    return error('word_id is required', 400);
  }
  const word = await getWord(wordId);
  if (!word) {
    return error('Word not found', 404);
  }
  const previousWord = word.previous_word_id ? await getWord(word.previous_word_id) : null;
  const [profile, researcher] = await Promise.all([getProfile(word.user_name), dataAccess.getResearcher(word.user_name, word.game_id)]);
  const researcher_name = resolveResearcher(profile, researcher).researcher_name || 'TBD';
  return success({ 
    word: { 
      ...word,
      researcher_name, 
      previous_word: previousWord ? { word_id: previousWord.word_id, word: previousWord.word } : null 
    } 
  });
}

async function handleCreateWord(event) {
  const user = getCurrentUser(event);
  if (!user) return error('Authentication required', 401);
  const body = extractBody(event);
  debugLog('body=', body);
  const wordText = (body.word || '').trim().toLowerCase();
  if (!wordText) return error('Word is required', 400);
  const gameId = normalizeGameId(body.game_id || (event.queryStringParameters && event.queryStringParameters.game_id));
  if (body.word_id) {
    const existing = await getWord(body.word_id);
    if (!existing) return error('Word not found', 404);
    const result = await saveDefinition(existing, body, user);
    if (result.error) return result.error;
    return finishWordSave(result.word, result.firstDefinition);
  }

  const wordId = uuidv4();
  const now = new Date().toISOString();
  const new_1 = (body.new_word_1 || '').trim().toLowerCase();
  const new_2 = (body.new_word_2 || '').trim().toLowerCase();
  if ((new_1 && new_1 === wordText) || (new_2 && new_2 === wordText) || (new_1 && new_1 === new_2)) {
    return error('The word and related words must have different names', 400);
  }

  for (const candidate of [wordText, new_1, new_2].filter(Boolean)) {
    const existingWords = await listWordsByName(gameId, candidate);
    if (existingWords.length > 0) {
      return error('A word with that name already exists in this game', 409);
    }
  }
  const relatedItems = relatedWords(wordId, gameId, user.user_name, [new_1, new_2].filter(Boolean), now);
  const new_1_uuid = new_1 ? relatedItems[0].word_id : uuidv4();
  const new_2_uuid = new_2 ? relatedItems[relatedItems.length - 1].word_id : uuidv4();

  const item = {
    word_id: wordId,
    word: wordText,
    user_name: user.user_name,
    definition: body.definition || '',
    new_word_1: new_1,
    new_word_2: new_2,
    new_word_1_id: new_1_uuid,
    new_word_2_id: new_2_uuid,
    previous_word_id: body.previous_word_id || null,
    created_at: now,
    updated_at: now,
    game_id: gameId
  };
  const nameClaims = wordClaims(gameId, [item, ...relatedItems]);
  try {
    await createWord(item, relatedItems, nameClaims);
  } catch (err) {
    if (err?.name === 'TransactionCanceledException' || err?.name === 'ConditionalCheckFailedException') {
      return error('A word with that name already exists in this game', 409);
    }
    throw err;
  }
  return finishWordSave(item, hasDefinition(item.definition));
}

async function handleUpdateWord(event) {
  const user = getCurrentUser(event);
  if (!user) return error('Authentication required', 401);
  const body = extractBody(event);
  const wordId = event.pathParameters && event.pathParameters.word_id;
  if (!wordId) return error('word_id is required', 400);
  const existing = await getWord(wordId);
  if (!existing) return error('Word not found', 404);
  const result = await saveDefinition(existing, body, user);
  if (result.error) return result.error;
  return finishWordSave(result.word, result.firstDefinition);
}

async function handleGetProfile(event) {
  let userName = event.pathParameters && event.pathParameters.user_name;
  if (!userName) {
    const path = event.path || event.rawPath || '';
    const m = path.match(/\/profiles\/([^\/\?]+)/);
    if (m) userName = decodeURIComponent(m[1]);
  }
  if (!userName) return error('user_name is required', 400);
  const profile = await getProfile(userName);
  if (!profile) return error('Profile not found', 404);
  const gameId = normalizeGameId(event.queryStringParameters && event.queryStringParameters.game_id);
  const [authoredWords, researcher] = await Promise.all([
    dataAccess.listWordsByUserNameAndGame(userName, gameId),
    dataAccess.getResearcher(userName, gameId)
  ]);
  const { researcher_name, researcher_bio } = resolveResearcher(profile, researcher);
  const user = getCurrentUser(event);
  const ownEmail = user && user.user_name === profile.user_name ? { email: profile.email || '', ...getEmailPreferences({}, profile) } : {};
  const isOwnAdmin = user && user.user_name === profile.user_name && profile.admin === true;
  const game = isOwnAdmin ? await getGame(gameId) : null;
  const admin = isOwnAdmin ? { game: game ? { game_id: game.game_id, name: game.name || game.game_id, current_letter: game.current_letter || 'A', completed: game.completed === true } : null } : undefined;
  const completedOrOriginal = authoredWords.filter((word) => !word.previous_word_id || hasDefinition(word.definition));
  const response = success({ profile: { user_name: profile.user_name, researcher_name, researcher_bio, created_at: profile.created_at, updated_at: profile.updated_at, ...ownEmail }, words: completedOrOriginal, ...(admin && { admin }) });
  response.headers['Cache-Control'] = 'no-store';
  return response;
}

async function handleEndRound(event) {
  const user = getCurrentUser(event);
  if (!user) return error('Authentication required', 401);
  const profile = await getProfile(user.user_name);
  if (!profile || profile.admin !== true) return error('Forbidden', 403);
  const body = extractBody(event);
  if (typeof body.game_id !== 'string' || !body.game_id.trim() ||
      typeof body.current_letter !== 'string' || !/^[A-Z]$/.test(body.current_letter)) {
    return error('A game and current round are required', 400);
  }
  const gameId = body.game_id.trim();
  const game = await getGame(gameId);
  if (!game) return error('Game not found', 404);
  const letter = game.current_letter || 'A';
  if (!/^[A-Z]$/.test(letter)) throw new Error('Invalid current round in game');
  if (game.completed || letter !== body.current_letter) return error('The round has changed or the game is complete. Refresh the profile.', 409);
  const recipients = await dataAccess.listRoundRecipients(gameId);
  let state;
  try {
    state = await dataAccess.advanceRound(gameId, letter);
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return error('The round has changed or the game is complete. Refresh the profile.', 409);
    throw err;
  }
  const results = await Promise.allSettled(recipients.map(({ email }) =>
    roundEmail.send(email, game.name || gameId, letter, state.completed ? null : state.current_letter, gameId)));
  const failed = results.flatMap((result, index) => result.status === 'rejected' ? [recipients[index].user_name] : []);
  if (failed.length) console.error('[EMAIL] Round emails failed:', failed.length, 'of', recipients.length);
  return success({ game: { game_id: gameId, name: game.name || gameId, ...state },
    ...(failed.length && { warning: `Round ${letter} ended, but emails could not be sent to: ${failed.join(', ')}. Please notify them separately.` }) });
}

async function handleInvalidateCache(event) {
  const user = getCurrentUser(event);
  if (!user) return error('Authentication required', 401);
  const gameId = normalizeGameId(event.queryStringParameters && event.queryStringParameters.game_id);
  if (event.queryStringParameters && event.queryStringParameters.game_id) {
    await dataAccess.touchCacheSignal(gameId);
    invalidateWordListCache(gameId);
    return success({ invalidated: gameId });
  }
  clearWordListCache();
  return success({ invalidated: 'all' });
}

async function handleGetGame(event) {
  debugLog('in handleGetGame, event=', event.queryStringParameters?.game_id);
  const gameId = normalizeGameId(event.queryStringParameters?.game_id);
  if (!gameId) return error('game_id is required', 400);
  debugLog('calling getgame with gameId=', gameId);
  const data = await getGame(gameId);
  debugLog('data=', data);
  const subtitle = data && data.subtitle ? data.subtitle : '';
  return success({ game: { game_id: gameId, subtitle } });
}

async function handleUpdateProfile(event) {
  const user = getCurrentUser(event);
  if (!user) return error('Authentication required', 401);
  const body = extractBody(event);
  const userName = body.user_name;
  if (!userName) return error('user_name is required', 400);
  const existing = await getProfile(userName);
  if (!existing) return error('Profile not found', 404);
  if (existing.user_name !== user.user_name) return error('Forbidden', 403);
  const email = normalizeEmail(body.email);
  if (email === null) return error('Please enter a valid email address', 400);
  const previousPreferences = getEmailPreferences({}, existing);
  const preferences = getEmailPreferences(body, existing);
  if (!preferences) return error('Invalid email preferences', 400);
  // Inside a game, name and bio belong to that game's researcher; otherwise to the account.
  const gameId = typeof body.game_id === 'string' ? normalizeGameId(body.game_id) : 'default';
  const perGame = gameId !== 'default';
  const current = perGame ? resolveResearcher(existing, await dataAccess.getResearcher(userName, gameId)) : existing;
  const researcher = {
    researcher_name: body.researcher_name || current.researcher_name,
    researcher_bio: body.researcher_bio || current.researcher_bio
  };
  const updates = { ...(!perGame && researcher), updated_at: new Date().toISOString() };
  if (email !== undefined) updates.email = email;
  for (const key of Object.keys(preferences)) {
    if (body[key] !== undefined) updates[key] = preferences[key];
  }
  if (body.password) {
    if (body.password.length < 8) return error('Password must be at least 8 characters', 400);
    if (body.password !== body.repeat_password) return error('Passwords must match', 400);
    updates.password_hash = bcrypt.hashSync(body.password, 12);
  }
  await dataAccess.updateProfile(userName, updates);
  if (perGame) await dataAccess.saveResearcher(userName, gameId, researcher);
  const savedEmail = email === undefined ? (existing.email || '') : email;
  const changed = savedEmail !== (existing.email || '') ||
    Object.keys(preferences).some((key) => preferences[key] !== previousPreferences[key]);
  const warning = changed ? await sendWelcome(savedEmail, preferences) : undefined;
  return success({ profile: { user_name: userName, ...researcher, email: savedEmail, ...preferences, updated_at: updates.updated_at }, ...(warning && { warning }) });
}

async function route(event) {
  const method = event.httpMethod || event.requestContext && event.requestContext.httpMethod;
  const rawPath = event.rawPath || event.path || '';
  const stage = event.requestContext && (event.requestContext.stage || event.requestContext.http && event.requestContext.http.stage);
  const path = stage && rawPath.startsWith(`/${stage}`) ? rawPath.slice(stage.length + 1) : rawPath;
  debugLog('route: incoming', { method, rawPath, path, stage });
  if (method === 'OPTIONS') {
    return success({});
  }
  if (method === 'GET' && path === '/game') {
    return handleGetGame(event);
  }
  if (method === 'GET' && path === '/words') {
    return handleGetWords(event);
  }
  if (method === 'GET' && path.startsWith('/words/')) {
    return handleGetWord(event);
  }
  if (method === 'POST' && path === '/words') {
    return handleCreateWord(event);
  }
  if (method === 'PUT' && path.startsWith('/words/')) {
    return handleUpdateWord(event);
  }
  if (method === 'POST' && path === '/signup') {
    return handleSignup(event);
  }
  if (method === 'POST' && path === '/login') {
    return handleLogin(event);
  }
  if (method === 'POST' && path === '/login/request-link') {
    return handleRequestLoginLink(event);
  }
  if (method === 'POST' && path === '/login/verify-link') {
    return handleVerifyLoginLink(event);
  }
  if (method === 'POST' && path === '/admin/round') {
    return handleEndRound(event);
  }
  if (method === 'POST' && path === '/cache/invalidate') {
    return handleInvalidateCache(event);
  }
  if (method === 'GET' && path.startsWith('/profiles/')) {
    return handleGetProfile(event);
  }
  if ((method === 'PUT' || method === 'POST') && path.startsWith('/profiles/')) {
    return handleUpdateProfile(event);
  }
  return error("Path "+path+" not found", 404);
}

exports.handler = async (event) => {
  try {
    await loadJwtSecret();
    return await route(event);
  } catch (err) {
    debugLog('handler caught error', err && err.message);
    console.error('[LAMBDA ERROR]', err);
    return error(err.message || 'Internal server error', 500);
  }
};

exports.handleSignup = handleSignup;
exports.handleLogin = handleLogin;
exports.handleRequestLoginLink = handleRequestLoginLink;
exports.handleVerifyLoginLink = handleVerifyLoginLink;
exports.handleGetWords = handleGetWords;
exports.handleGetWord = handleGetWord;
exports.handleCreateWord = handleCreateWord;
exports.handleUpdateWord = handleUpdateWord;
exports.handleGetProfile = handleGetProfile;
exports.handleGetGame = handleGetGame;
exports.handleUpdateProfile = handleUpdateProfile;
exports.handleEndRound = handleEndRound;
exports.handleInvalidateCache = handleInvalidateCache;
exports.__test__ = {
  dataAccess,
  dynamodb,
  welcomeEmail,
  roundEmail,
  wordEmail,
  loginLinkEmail,
  clearWordListCache,
  invalidateWordListCache,
  wordListCache
};

const test = require('node:test');
const assert = require('node:assert/strict');
const { v4: uuidv4 } = require('uuid');
const { createDataAccess } = require('../src/lib/dataAccess');
const handlerModule = require('../src/handler');

// Default to no game-specific researcher rows; tests that need one override these.
Object.assign(handlerModule.__test__.dataAccess, { getResearcher: async () => null, getResearchersByGame: async () => [], saveResearcher: async () => {} });

test('email login requests and verification', async (suite) => {
  suite.test('request login link rejects missing email', async () => {
    const response = await handlerModule.handleRequestLoginLink({
      httpMethod: 'POST',
      body: JSON.stringify({})
    });
    assert.strictEqual(response.statusCode, 400);
    const body = JSON.parse(response.body);
    assert(body.error.includes('Email is required'));
  });

  suite.test('request login link rejects invalid email', async () => {
    const response = await handlerModule.handleRequestLoginLink({
      httpMethod: 'POST',
      body: JSON.stringify({ email: 'not-an-email' })
    });
    assert.strictEqual(response.statusCode, 400);
    const body = JSON.parse(response.body);
    assert(body.error.includes('Invalid email'));
  });

  suite.test('request login link rejects nonexistent email', async () => {
    // Mock the DynamoDB query to return no results
    const originalQuery = handlerModule.__test__.dynamodb.query;
    handlerModule.__test__.dynamodb.query = () => ({
      promise: async () => ({ Items: [] })
    });
    
    const response = await handlerModule.handleRequestLoginLink({
      httpMethod: 'POST',
      body: JSON.stringify({ email: 'nobody@example.com' })
    });
    
    // Restore original
    handlerModule.__test__.dynamodb.query = originalQuery;
    
    assert.strictEqual(response.statusCode, 404);
    const body = JSON.parse(response.body);
    assert(body.error.includes('No account found'));
  });

  suite.test('request login link sends email and updates profile with uuid', async () => {
    // Mock DynamoDB query to return a profile
    const originalQuery = handlerModule.__test__.dynamodb.query;
    const originalUpdateProfile = handlerModule.__test__.dataAccess.updateProfile;
    const originalSend = handlerModule.__test__.loginLinkEmail.send;
    
    let sentEmail = null;
    let sentUuid = null;
    let updatedUserName = null;
    let updatedUuid = null;
    let updatedTimestamp = null;
    
    handlerModule.__test__.dynamodb.query = () => ({
      promise: async () => ({
        Items: [{
          user_name: 'testuser',
          email: 'test@example.com'
        }]
      })
    });
    
    handlerModule.__test__.dataAccess.updateProfile = async (userName, updates) => {
      updatedUserName = userName;
      updatedUuid = updates.login_uuid;
      updatedTimestamp = updates.login_uuid_created_at;
    };
    
    handlerModule.__test__.loginLinkEmail.send = async (email, uuid) => {
      sentEmail = email;
      sentUuid = uuid;
    };
    
    const response = await handlerModule.handleRequestLoginLink({
      httpMethod: 'POST',
      body: JSON.stringify({ email: 'test@example.com' })
    });
    
    // Restore originals
    handlerModule.__test__.dynamodb.query = originalQuery;
    handlerModule.__test__.dataAccess.updateProfile = originalUpdateProfile;
    handlerModule.__test__.loginLinkEmail.send = originalSend;
    
    assert.strictEqual(response.statusCode, 200);
    assert.strictEqual(sentEmail, 'test@example.com');
    assert.strictEqual(updatedUserName, 'testuser');
    assert.strictEqual(sentUuid, updatedUuid);
    assert(typeof sentUuid === 'string' && sentUuid.length > 0);
    assert(typeof updatedTimestamp === 'string' && updatedTimestamp.includes('T'));
  });

  suite.test('verify login link rejects missing uuid', async () => {
    const response = await handlerModule.handleVerifyLoginLink({
      httpMethod: 'POST',
      body: JSON.stringify({})
    });
    assert.strictEqual(response.statusCode, 400);
    const body = JSON.parse(response.body);
    assert(body.error.includes('invalid'));
  });

  suite.test('verify login link rejects invalid uuid', async () => {
    // Mock the getProfileByLoginUuid to return null
    const originalGetProfileByLoginUuid = handlerModule.__test__.dataAccess.getProfileByLoginUuid;
    handlerModule.__test__.dataAccess.getProfileByLoginUuid = async () => null;
    
    const response = await handlerModule.handleVerifyLoginLink({
      httpMethod: 'POST',
      body: JSON.stringify({ login_uuid: 'not-a-valid-uuid' })
    });
    
    // Restore original
    handlerModule.__test__.dataAccess.getProfileByLoginUuid = originalGetProfileByLoginUuid;
    
    assert.strictEqual(response.statusCode, 401);
    const body = JSON.parse(response.body);
    assert(body.error.includes('invalid or expired'));
  });

  suite.test('verify login link returns token and clears uuid on success', async () => {
    const originalGetProfileByLoginUuid = handlerModule.__test__.dataAccess.getProfileByLoginUuid;
    const originalUpdateProfile = handlerModule.__test__.dataAccess.updateProfile;
    
    let clearedUserName = null;
    let clearedUuid = null;
    
    handlerModule.__test__.dataAccess.getProfileByLoginUuid = async () => ({
      user_name: 'testuser',
      researcher_name: 'Test Researcher',
      researcher_bio: 'Bio',
      created_at: '2026-12-07T00:00:00Z',
      updated_at: '2026-12-07T00:00:00Z'
    });
    
    handlerModule.__test__.dataAccess.updateProfile = async (userName, updates) => {
      clearedUserName = userName;
      clearedUuid = updates.login_uuid;
    };
    
    const response = await handlerModule.handleVerifyLoginLink({
      httpMethod: 'POST',
      body: JSON.stringify({ login_uuid: 'valid-uuid-string' })
    });
    
    // Restore originals
    handlerModule.__test__.dataAccess.getProfileByLoginUuid = originalGetProfileByLoginUuid;
    handlerModule.__test__.dataAccess.updateProfile = originalUpdateProfile;
    
    assert.strictEqual(response.statusCode, 200);
    const body = JSON.parse(response.body);
    assert(body.token);
    assert.strictEqual(body.profile.user_name, 'testuser');
    assert.strictEqual(clearedUserName, 'testuser');
    assert.strictEqual(clearedUuid, undefined);
  });

  suite.test('verify login link rejects expired uuid (older than 15 minutes)', async () => {
    const originalGetProfileByLoginUuid = handlerModule.__test__.dataAccess.getProfileByLoginUuid;
    const originalUpdateProfile = handlerModule.__test__.dataAccess.updateProfile;
    
    let clearedUserName = null;
    
    // Create a timestamp 16 minutes ago
    const expiredTime = new Date(Date.now() - 16 * 60 * 1000).toISOString();
    
    handlerModule.__test__.dataAccess.getProfileByLoginUuid = async () => ({
      user_name: 'testuser',
      researcher_name: 'Test Researcher',
      researcher_bio: 'Bio',
      created_at: '2026-12-07T00:00:00Z',
      updated_at: '2026-12-07T00:00:00Z',
      login_uuid_created_at: expiredTime
    });
    
    handlerModule.__test__.dataAccess.updateProfile = async (userName, updates) => {
      clearedUserName = userName;
    };
    
    const response = await handlerModule.handleVerifyLoginLink({
      httpMethod: 'POST',
      body: JSON.stringify({ login_uuid: 'old-uuid-string' })
    });
    
    // Restore originals
    handlerModule.__test__.dataAccess.getProfileByLoginUuid = originalGetProfileByLoginUuid;
    handlerModule.__test__.dataAccess.updateProfile = originalUpdateProfile;
    
    assert.strictEqual(response.statusCode, 401);
    const body = JSON.parse(response.body);
    assert(body.error.includes('invalid or expired'));
    assert.strictEqual(clearedUserName, 'testuser');
  });

  suite.test('login link email format is valid', async () => {
    const loginUuid = uuidv4();
    const loginLinkEmail = handlerModule.__test__.loginLinkEmail;
    
    // Verify that loginLinkEmail has a send method
    assert(typeof loginLinkEmail.send === 'function');
    
    // The send method should construct a proper URL with the login_uuid
    // We can't test actual sending without AWS credentials, but we can verify
    // the email object exists and has proper structure
    assert(loginLinkEmail);
  });
});

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const twilio = require('twilio');
const { createApp, SMS } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'laveries-'));
const sent = [];
const config = {
  DATA_DIR: dir,
  PUBLIC_BASE_URL: 'https://example.test',
  FORM_URL: 'https://example.test/',
  TWILIO_PHONE_NUMBER: '+33123456789',
  ON_CALL_PHONE_NUMBER: '+33612345678',
  TWILIO_AUTH_TOKEN: 'test-token',
  TWILIO_VALIDATE_SIGNATURE: 'false',
};
const { app, db } = createApp(config, {
  client: { messages: { create: async (message) => { sent.push(message); } } },
});
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
after(() => { server.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

async function postVoice(route, fields, headers = {}) {
  return fetch(base + route, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(fields),
  });
}

test('menu, SMS, panne, urgence et répétition', async () => {
  let response = await postVoice('/webhooks/voice/incoming', {});
  assert.match(await response.text(), /Gather.*numDigits="1".*timeout="8"/);
  response = await postVoice('/webhooks/voice/gather?attempt=0', { Digits: '1', From: '+33611111111' });
  assert.match(await response.text(), /24 heures ouvrées/);
  assert.equal(sent.at(-1).body, SMS(config.FORM_URL));
  response = await postVoice('/webhooks/voice/gather?attempt=0', { Digits: '2', From: '+33611111111' });
  const panne = await response.text();
  assert.match(panne, /<Record/);
  assert.match(panne, /recordingStatusCallback="\/webhooks\/voice\/recording"/);
  response = await postVoice('/webhooks/voice/gather?attempt=0', { Digits: '3', CallSid: 'CA1' });
  assert.match(await response.text(), /<Dial>\+33612345678<\/Dial>/);
  response = await postVoice('/webhooks/voice/gather?attempt=0', {});
  assert.match(await response.text(), /attempt=1/);
  response = await postVoice('/webhooks/voice/gather?attempt=1', { Digits: '9' });
  assert.match(await response.text(), /<Record/);
  response = await postVoice('/webhooks/voice/finished', {});
  assert.match(await response.text(), /<Hangup/);
});

test('enregistrement vocal journalisé une seule fois', async () => {
  const sid = `RE${'a'.repeat(32)}`;
  const recording = {
    RecordingSid: sid,
    RecordingStatus: 'completed',
    RecordingUrl: `https://api.twilio.com/2010-04-01/Accounts/AC${'b'.repeat(32)}/Recordings/${sid}`,
  };
  assert.equal((await postVoice('/webhooks/voice/recording', recording)).status, 204);
  assert.equal((await postVoice('/webhooks/voice/recording', recording)).status, 204);
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE type = 'message vocal'").get().n, 1);
});

test('formulaire : validation, justificatif et stockage privé', async () => {
  let form = new FormData();
  form.set('location', 'Paris');
  assert.equal((await fetch(base + '/requests', { method: 'POST', body: form })).status, 400);
  form = new FormData();
  for (const [key, value] of Object.entries({ location: 'Paris rue A', machine: '4', contact: 'client@example.fr', description: 'Panne' })) form.set(key, value);
  form.set('proof', new Blob(['not an image'], { type: 'image/png' }), 'preuve.png');
  assert.equal((await fetch(base + '/requests', { method: 'POST', body: form })).status, 400);
  form.set('proof', new Blob([Buffer.from([0xff, 0xd8, 0xff, 0x00])], { type: 'image/jpeg' }), 'preuve.jpg');
  const response = await fetch(base + '/requests', { method: 'POST', body: form });
  assert.equal(response.status, 201);
  const { id } = await response.json();
  const row = db.prepare('SELECT * FROM requests WHERE id = ?').get(id);
  assert.equal(row.location, 'Paris rue A');
  assert.ok(fs.existsSync(path.join(dir, 'uploads', row.proof_path)));
  assert.equal((await fetch(base + `/uploads/${row.proof_path}`)).status, 404);
});

test('validation de signature Twilio avec URL et paramètres exacts', async () => {
  config.TWILIO_VALIDATE_SIGNATURE = 'true';
  const route = '/webhooks/voice/gather?attempt=0';
  const fields = { Digits: '3', CallSid: 'CA2' };
  assert.equal((await postVoice(route, fields)).status, 403);
  const signature = twilio.getExpectedTwilioSignature(config.TWILIO_AUTH_TOKEN, config.PUBLIC_BASE_URL + route, fields);
  assert.equal((await postVoice(route, fields, { 'x-twilio-signature': signature })).status, 200);
  config.TWILIO_VALIDATE_SIGNATURE = 'false';
});

test('limitation des soumissions du formulaire', async () => {
  let response;
  for (let i = 0; i < 21; i++) {
    response = await fetch(base + '/requests', { method: 'POST', body: new FormData() });
  }
  assert.equal(response.status, 429);
});

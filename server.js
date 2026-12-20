require('dotenv').config({ quiet: true });

const express = require('express');
const { rateLimit } = require('express-rate-limit');
const multer = require('multer');
const twilio = require('twilio');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MENU = 'Bonjour, vous êtes sur la ligne d’assistance de nos laveries. Pour un problème de paiement, de monnaie ou une demande de remboursement, tapez 1. Pour une machine bloquée ou en panne, tapez 2. Uniquement en cas d’urgence sécurité — fuite d’eau importante, fumée, odeur de brûlé ou coupure électrique générale — tapez 3.';
const SMS = (url) => `Assistance Laveries
Pour signaler une panne ou demander un remboursement, complétez ce formulaire (30 sec) :
${url}
Pensez à préciser :
• La laverie (ville/rue)
• Le n° de la machine
• Le montant & l’heure du paiement
Urgence sécurité (fuite, fumée, coupure totale) : rappelez et tapez 3.`;
const voice = { language: 'fr-FR', voice: 'Polly.Celine' };

function createApp(config = process.env, overrides = {}) {
  const dataDir = path.resolve(config.DATA_DIR || './data');
  const uploadDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true, mode: 0o700 });
  const db = overrides.db || new DatabaseSync(path.join(dataDir, 'laveries.sqlite'));
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS requests (
      id TEXT PRIMARY KEY, created_at TEXT NOT NULL, location TEXT NOT NULL,
      machine TEXT NOT NULL, contact TEXT NOT NULL, description TEXT NOT NULL,
      amount TEXT, payment_time TEXT, proof_path TEXT
    );
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY, created_at TEXT NOT NULL, type TEXT NOT NULL, details TEXT NOT NULL
    );`);

  const client = overrides.client || (config.TWILIO_ACCOUNT_SID && config.TWILIO_AUTH_TOKEN
    ? twilio(config.TWILIO_ACCOUNT_SID, config.TWILIO_AUTH_TOKEN) : null);
  const app = express();
  app.disable('x-powered-by');
  if (config.TRUST_PROXY_HOPS && /^[1-5]$/.test(config.TRUST_PROXY_HOPS)) {
    app.set('trust proxy', Number(config.TRUST_PROXY_HOPS));
  }
  app.use(express.urlencoded({ extended: false, limit: '16kb' }));
  app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));

  function logEvent(id, type, details) {
    return db.prepare('INSERT OR IGNORE INTO events VALUES (?, ?, ?, ?)').run(
      id, new Date().toISOString(), type, JSON.stringify(details),
    ).changes > 0;
  }

  async function notify(type, details) {
    const jobs = [];
    if (client && config.TWILIO_PHONE_NUMBER && config.NOTIFICATION_PHONE_NUMBER) {
      jobs.push(client.messages.create({
        from: config.TWILIO_PHONE_NUMBER,
        to: config.NOTIFICATION_PHONE_NUMBER,
        body: `Assistance Laveries : ${type}. ${details.recordingUrl || `Référence : ${details.id}`}`,
      }));
    }
    if (config.NOTIFICATION_WEBHOOK_URL) {
      jobs.push(fetch(config.NOTIFICATION_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type, ...details }),
        signal: AbortSignal.timeout(5000),
      }).then((response) => {
        if (!response.ok) throw new Error(`Notification webhook: HTTP ${response.status}`);
      }));
    }
    const results = await Promise.allSettled(jobs);
    if (results.some((result) => result.status === 'rejected')) console.error('Échec d’une notification.');
  }

  function validateTwilio(req, res, next) {
    if (config.TWILIO_VALIDATE_SIGNATURE === 'false') return next();
    if (!config.TWILIO_AUTH_TOKEN || !config.PUBLIC_BASE_URL) return res.sendStatus(503);
    const url = `${config.PUBLIC_BASE_URL.replace(/\/$/, '')}${req.originalUrl}`;
    if (!twilio.validateRequest(config.TWILIO_AUTH_TOKEN, req.get('X-Twilio-Signature') || '', url, req.body || {})) {
      return res.sendStatus(403);
    }
    next();
  }

  function record(response) {
    response.say(voice, 'Vous pouvez laisser un message après le bip. Votre message sera enregistré.');
    response.record({
      maxLength: 60,
      action: '/webhooks/voice/finished',
      method: 'POST',
      recordingStatusCallback: '/webhooks/voice/recording',
      recordingStatusCallbackMethod: 'POST',
      recordingStatusCallbackEvent: 'completed',
    });
    response.hangup();
  }

  function menu(response, attempt) {
    const gather = response.gather({
      numDigits: 1, timeout: 8, actionOnEmptyResult: true,
      action: `/webhooks/voice/gather?attempt=${attempt}`, method: 'POST',
    });
    gather.say(voice, MENU);
  }

  function reply(res, response) {
    res.type('text/xml').send(response.toString());
  }

  app.post('/webhooks/voice/incoming', validateTwilio, (req, res) => {
    const response = new twilio.twiml.VoiceResponse();
    menu(response, 0);
    reply(res, response);
  });

  app.post('/webhooks/voice/gather', validateTwilio, async (req, res) => {
    const response = new twilio.twiml.VoiceResponse();
    const digit = req.body.Digits;
    if (digit === '1' || digit === '2') {
      try {
        if (!client || !config.TWILIO_PHONE_NUMBER || !config.FORM_URL || !req.body.From) throw new Error('Missing SMS configuration');
        await client.messages.create({ to: req.body.From, from: config.TWILIO_PHONE_NUMBER, body: SMS(config.FORM_URL) });
      } catch {
        console.error('Échec de l’envoi du SMS à l’appelant.');
        response.say(voice, 'Nous ne pouvons pas envoyer de SMS pour le moment. Merci de laisser un message après le bip.');
        record(response);
        return reply(res, response);
      }
      if (digit === '1') {
        response.say(voice, 'Un SMS contenant un lien de remboursement vient de vous être envoyé. Merci d’y indiquer la laverie, le numéro de la machine et votre preuve de paiement. Votre demande sera traitée sous 24 heures ouvrées. À bientôt.');
        response.hangup();
      } else {
        response.say(voice, 'Si une porte de lave-linge est bloquée, vérifiez que le cycle est bien terminé et attendez 2 minutes avant de réessayer. Si la panne persiste, nous vous envoyons un SMS pour signaler la machine et demander un remboursement. Merci de laisser votre message après le bip si votre linge est bloqué à l’intérieur.');
        record(response);
      }
    } else if (digit === '3') {
      let shouldNotify = true;
      try {
        shouldNotify = logEvent(`emergency:${req.body.CallSid || randomUUID()}`, 'urgence', {});
      } catch {
        console.error('Échec de la journalisation de l’urgence.');
      }
      if (shouldNotify) void notify('urgence', { id: req.body.CallSid || 'appel' }).catch(() => console.error('Échec de notification de l’urgence.'));
      response.say(voice, 'Nous vous mettons en relation avec l’astreinte technique. Merci de préciser immédiatement le nom de la laverie et la nature de l’urgence.');
      if (config.ON_CALL_PHONE_NUMBER) response.dial(config.ON_CALL_PHONE_NUMBER);
      else {
        response.say(voice, 'L’astreinte est indisponible. En cas de danger immédiat, contactez les services de secours.');
        record(response);
      }
    } else if (req.query.attempt === '0') {
      menu(response, 1);
    } else {
      record(response);
    }
    reply(res, response);
  });

  app.post('/webhooks/voice/finished', validateTwilio, (req, res) => {
    const response = new twilio.twiml.VoiceResponse();
    response.hangup();
    reply(res, response);
  });

  app.post('/webhooks/voice/recording', validateTwilio, async (req, res) => {
    const { RecordingSid, RecordingUrl, RecordingStatus } = req.body;
    if (RecordingStatus === 'completed' && /^RE[0-9a-f]{32}$/i.test(RecordingSid || '') &&
        /^https:\/\/api\.twilio\.com\/2010-04-01\/Accounts\/AC[0-9a-f]{32}\/Recordings\/RE[0-9a-f]{32}$/i.test(RecordingUrl || '') &&
        RecordingUrl.endsWith(RecordingSid)) {
      if (logEvent(`recording:${RecordingSid}`, 'message vocal', { recordingUrl: RecordingUrl })) {
        await notify('message vocal', { id: RecordingSid, recordingUrl: RecordingUrl });
      }
    }
    res.sendStatus(204);
  });

  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 6, fieldSize: 4096 } });
  const formLimit = rateLimit({
    windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false,
    message: { error: 'Trop de demandes. Veuillez réessayer plus tard.' },
  });
  app.post('/requests', formLimit, upload.single('proof'), async (req, res) => {
    const { location, machine, contact, description, amount = '', payment_time = '' } = req.body;
    const emailParts = typeof contact === 'string' ? contact.trim().split('@') : [];
    const validEmail = emailParts.length === 2 && emailParts.every((part) => /^[^\s@]+$/.test(part))
      && emailParts[1].includes('.');
    const valid = [location, machine, contact, description].every((v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 2000)
      && (validEmail || /^\+?[\d ()-]{6,25}$/.test(contact.trim()))
      && typeof amount === 'string' && (amount === '' || /^\d{1,7}([.,]\d{1,2})?$/.test(amount.trim()))
      && typeof payment_time === 'string' && (payment_time === '' || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(payment_time));
    if (!valid) return res.status(400).json({ error: 'Veuillez remplir les champs obligatoires.' });
    let extension;
    if (req.file) {
      const b = req.file.buffer;
      if (b.length >= 3 && b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) extension = 'jpg';
      else if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) extension = 'png';
      else if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') extension = 'webp';
      else if (b.subarray(0, 5).toString('ascii') === '%PDF-') extension = 'pdf';
      else return res.status(400).json({ error: 'Justificatif invalide : utilisez une image JPEG, PNG, WebP ou un PDF.' });
    }
    const id = randomUUID();
    const proofPath = extension ? `${id}.${extension}` : null;
    let written = false;
    try {
      if (proofPath) {
        fs.writeFileSync(path.join(uploadDir, proofPath), req.file.buffer, { mode: 0o600, flag: 'wx' });
        written = true;
      }
      db.prepare('INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        id, new Date().toISOString(), location.trim(), machine.trim(), contact.trim(),
        description.trim(), amount.trim(), payment_time.trim(), proofPath,
      );
    } catch (error) {
      if (written) fs.rmSync(path.join(uploadDir, proofPath), { force: true });
      console.error('Échec de l’enregistrement du dossier.', error.message);
      return res.status(500).json({ error: 'Impossible d’enregistrer votre demande. Réessayez plus tard.' });
    }
    await notify('nouveau dossier', { id });
    res.status(201).json({ id });
  });

  app.use((err, req, res, next) => {
    if (err instanceof multer.MulterError) return res.status(400).json({ error: 'Fichier trop volumineux ou formulaire invalide (5 Mo maximum).' });
    console.error('Erreur serveur.');
    res.status(500).json({ error: 'Une erreur est survenue.' });
  });
  return { app, db };
}

if (require.main === module) {
  const config = process.env;
  if (!config.PUBLIC_BASE_URL || !config.FORM_URL || !config.TWILIO_ACCOUNT_SID || !config.TWILIO_AUTH_TOKEN || !config.TWILIO_PHONE_NUMBER || !config.ON_CALL_PHONE_NUMBER) {
    console.error('Configuration manquante : voir .env.example.');
    process.exit(1);
  }
  const { app } = createApp(config);
  app.listen(Number(config.PORT) || 3000, () => console.log('Serveur démarré.'));
}

module.exports = { createApp, SMS };

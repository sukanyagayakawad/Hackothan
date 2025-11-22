const Datastore = require('nedb-promises');
const path = require('path');
const fs = require('fs');

const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const events = Datastore.create({ filename: path.join(dataDir, 'events.db'), autoload: true });
const signups = Datastore.create({ filename: path.join(dataDir, 'signups.db'), autoload: true });
const swaps = Datastore.create({ filename: path.join(dataDir, 'swaps.db'), autoload: true });
const users = Datastore.create({ filename: path.join(dataDir, 'users.db'), autoload: true });
const verifications = Datastore.create({ filename: path.join(dataDir, 'verifications.db'), autoload: true });
const volunteers = Datastore.create({ filename: path.join(dataDir, 'volunteers.db'), autoload: true });
const aiCalls = Datastore.create({ filename: path.join(dataDir, 'ai_calls.db'), autoload: true });

module.exports = { events, signups, swaps, users, verifications, volunteers, aiCalls };

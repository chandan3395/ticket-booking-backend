// Reuse verified private PostgreSQL credentials; never print or commit their values.
const fs = require('node:fs');
const path = require('node:path');
const { projectRoot } = require('../src/config/paths');
const crypto = require('node:crypto');
const dotenv = require('dotenv');
const {Client} = require('pg');

async function main() {
  if (process.env.NODE_ENV === 'production') throw new Error('Local simulation setup is forbidden in production');
  const source = dotenv.parse(fs.readFileSync(path.join(projectRoot,'.env')));
  const targetPath = path.join(projectRoot,'.env.simulation');
  const existing = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, 'utf8') : '';
  const target = dotenv.parse(existing);
  if (target.PGDATABASE && target.PGDATABASE !== 'ticket_booking_simulation') throw new Error('Refusing to replace a different database target');
  const fields = ['PGHOST','PGPORT','PGUSER','PGPASSWORD'];
  const values = Object.fromEntries(fields.map(key => [key, target[key] || source[key] || (key === 'PGPORT' ? '5432' : '')]));
  if (!values.PGHOST || !values.PGUSER) throw new Error('Configure private PostgreSQL settings in .env first');
  if (target.DATABASE_URL) throw new Error('Existing DATABASE_URL requires manual review; no configuration changed');
  const options = {host:values.PGHOST,port:Number(values.PGPORT),user:values.PGUSER,password:values.PGPASSWORD,connectionTimeoutMillis:3000};
  const admin = new Client({...options,database:'postgres'});
  await admin.connect();
  try {
    if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname='ticket_booking_simulation'")).rowCount) {
      await admin.query('CREATE DATABASE ticket_booking_simulation');
    }
  } finally {await admin.end();}
  const probe = new Client({...options,database:'ticket_booking_simulation'});
  await probe.connect();
  try {
    if ((await probe.query('SELECT current_database() AS name')).rows[0].name !== 'ticket_booking_simulation') throw new Error('Database identity mismatch');
  } finally {await probe.end();}
  const secret = () => crypto.randomBytes(32).toString('hex');
  Object.assign(values, {PGDATABASE:'ticket_booking_simulation',PORT:'3001',
    SIMULATION_CONTROL_TOKEN:secret(),MOCK_PAYMENT_WEBHOOK_SECRET:secret(),
    MOCK_PAYMENT_SIMULATION_TOKEN:secret(),SIMULATION_OPERATOR_PASSWORD:secret(),
    MOCK_PAYMENT_SIMULATION_ENABLED:'true',SIMULATION_UI_ORIGIN:'http://127.0.0.1:5173'});
  // Preserve every existing non-empty setting. Append only absent settings, with dotenv-safe quoting.
  const additions = Object.entries(values).filter(([key]) => !target[key]);
  if (additions.some(([,value]) => /[\r\n"`]/.test(value))) throw new Error('Connection values need manual dotenv quoting; no file changed');
  const updated=existing + '\n' + additions.map(([key,value]) => `${key}="${value}"`).join('\n') + '\n';
  const roundTrip=dotenv.parse(updated);
  if(additions.some(([key,value])=>roundTrip[key]!==value))throw new Error('Connection values need manual dotenv quoting; no file changed');
  fs.writeFileSync(targetPath, updated, {mode:0o600});
  console.log('Verified ticket_booking_simulation; filled missing private settings. No secret values printed. Run npm run migrate:simulation next.');
}
main().catch(error => {console.error('Simulation setup failed:', error.code || error.message);process.exitCode=1;});

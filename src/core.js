// SF Desk's shared core: the Salesforce logic and the JSON API the page uses, with nothing tied to Node.js,
// so the same code runs in the desktop server (src/server.js, through Express) and in the iPhone app
// (JavaScriptCore, through src/router.js). The host passes in what differs (see createApi): the router,
// the local store, how to reach the network and renew a Salesforce login, and the calendars it can read.

import { sha1Hex } from './sha1.js';

// Settings: .env on the desktop; on the iPhone, whatever the app puts in globalThis.sfdeskEnv.
const env = globalThis.process?.env || globalThis.sfdeskEnv || {};
const API = env.SF_API_VERSION || 'v62.0';
const LOGIN_URL = (env.SF_LOGIN_URL || 'https://login.salesforce.com').replace(/\/$/, '');

// From the host (see createApi).
let store, graphCal = null, MARK_ENABLED = false, host = {};
let doFetch = (...args) => globalThis.fetch(...args);
// A calendar source: 'salesforce', or 'graph:' and a Microsoft 365 calendar Id. Anything else (a Mac or Outlook
// calendar from before only these two) reads as Salesforce.
const isGraphSource = (source) => !!graphCal && String(source || '').startsWith('graph:');

// Routes are recorded as this module loads, then put on the host's router by createApi.
const routes = [];
const api = Object.fromEntries(['use', 'get', 'post', 'patch', 'put', 'delete'].map((m) => [m, (...args) => routes.push([m, args])]));

// Fields the app reads and is allowed to write. Edit these lists to add more.
const ACCOUNT_FIELDS = ['Name', 'Type', 'Industry', 'Phone', 'Website', 'AnnualRevenue',
  'NumberOfEmployees', 'BillingCity', 'BillingState', 'Description'];
const OPP_FIELDS = ['Name', 'StageName', 'Amount', 'CloseDate', 'Probability', 'NextStep', 'Description'];
const ACCOUNT_READ = ['Id', ...ACCOUNT_FIELDS, 'OwnerId', 'Owner.Name', 'LastModifiedDate'];
const OPP_READ = ['Id', 'AccountId', ...OPP_FIELDS, 'IsClosed', 'Owner.Name', 'Pricebook2.Name', 'CreatedDate', 'LastModifiedDate'];

// The "Deal Support" object attached to opportunities. Found by its label unless these name it:
// SF_DEAL_SUPPORT_OBJECT is its API name (e.g. Deal_Support__c), SF_DEAL_SUPPORT_OPP_FIELD its
// lookup to Opportunity (only needed if it has more than one).
const DEAL_SUPPORT_OBJECT = env.SF_DEAL_SUPPORT_OBJECT || '';
const DEAL_SUPPORT_OPP_FIELD = env.SF_DEAL_SUPPORT_OPP_FIELD || '';
// Which Deal Support fields to show, comma-separated API names. Default: the fields on its page layout.
const DEAL_SUPPORT_FIELDS = (env.SF_DEAL_SUPPORT_FIELDS || '').split(',').map((f) => f.trim()).filter(Boolean);
// Deal Support fields the form treats as optional even when the page layout marks them required,
// comma-separated API names; fields labelled like these are included too. Salesforce still rejects the
// save if the field itself (or a validation rule) requires them.
const DEAL_SUPPORT_OPTIONAL = (env.SF_DEAL_SUPPORT_OPTIONAL ?? 'IdentityNow_Platform_Modules__c,Integration_Modules_for_SaaS__c')
  .split(',').map((f) => f.trim().toLowerCase()).filter(Boolean);
const optionalByLabel = /platform capabilit|integration modules?/i;
// Field types the Deal Support form knows how to show.
const DS_TYPES = new Set(['string', 'textarea', 'email', 'phone', 'url', 'picklist', 'multipicklist', 'boolean',
  'date', 'datetime', 'double', 'currency', 'percent', 'int', 'reference']);

// The "Lead SE" field used for the "only where I'm Lead SE" filter. Set SF_LEAD_SE_FIELD to its API
// name (e.g. Lead_SE__c) if auto-detection by its label "Lead SE" doesn't find it.
const LEAD_SE_FIELD = env.SF_LEAD_SE_FIELD || '';
// The Account fields behind the "My Accounts" filter, comma-separated API names. Default: found by label
// (see MY_ACCOUNT_ROLES). SF_BOAT_FIELD names the "SailPoint BOAT" field if its label doesn't find it.
const MY_ACCOUNT_FIELDS = (env.SF_MY_ACCOUNT_FIELDS || '').split(',').map((f) => f.trim()).filter(Boolean);
const BOAT_FIELD = env.SF_BOAT_FIELD || '';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

// ---------- Salesforce REST helpers ----------

// raw: return the response's text as it is (e.g. a file's content) rather than parsed JSON.
async function sf(req, method, urlPath, { body, headers = {}, raw = false } = {}, retried = false) {
  const t = req.session.sf;
  if (!t) throw new HttpError(401, 'Not connected to Salesforce');
  let r;
  try {
    r = await doFetch(t.instance_url + urlPath, {
      method,
    headers: {
        Authorization: `Bearer ${t.access_token}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new HttpError(503, "Can't reach Salesforce. Check your connection and try again.");
  }

  if (r.status === 401 && !retried && (t.refresh_token || t.cli || t.native)) {
    await host.refreshAccess(req);
    return sf(req, method, urlPath, { body, headers, raw }, true);
  }
  if (r.status === 412) {
    throw new HttpError(409, 'Someone changed this record in Salesforce after you loaded it. ' +
      'Reload it to see the latest values, then reapply your edit.');
  }
  if (r.status === 204) return null;

  const text = await r.text();
  if (raw && r.ok) return text;
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { message: text }; }
  if (!r.ok) {
    const msg = Array.isArray(data)
      ? data.map((e) => e.message + (e.fields?.length ? ` (${e.fields.join(', ')})` : '')).join('; ')
      : data?.message || r.statusText;
    throw new HttpError(r.status === 401 ? 401 : r.status >= 500 ? 502 : r.status, msg);
  }
  return data;
}

function stripAttrs(rec) {
  const { attributes, ...rest } = rec;
  // Related records (Owner, CreatedBy) come back with their own attributes; keep just the fields.
  for (const [k, v] of Object.entries(rest)) if (v && typeof v === 'object' && v.attributes) rest[k] = stripAttrs(v);
  return rest;
}

async function query(req, soql, max = 2000) {
  let data = await sf(req, 'GET', `/services/data/${API}/query?q=${encodeURIComponent(soql)}`);
  const out = [...data.records];
  while (!data.done && data.nextRecordsUrl && out.length < max) {
    data = await sf(req, 'GET', data.nextRecordsUrl);
    out.push(...data.records);
  }
  return out.map(stripAttrs);
}

function sfId(value) {
  const id = String(value || '');
  if (!/^[a-zA-Z0-9]{15}([a-zA-Z0-9]{3})?$/.test(id)) throw new HttpError(400, 'Invalid Salesforce Id');
  return id;
}

// Escape a user string for use inside a SOQL LIKE '%...%' literal.
const soqlLike = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/%/g, '\\%').replace(/_/g, '\\_');

// Salesforce returns "2026-10-12T15:48:00.000+0000"; normalise for Date parsing.
const toHttpDate = (sfDate) => new Date(String(sfDate).replace(/\+0000$/, 'Z')).toUTCString();

async function updateRecord(req, sobject, allowed, readFields) {
  const id = sfId(req.params.id);
  const { fields = {}, lastModified } = req.body || {};
  const body = {};
  for (const [k, v] of Object.entries(fields)) {
    if (!allowed.includes(k)) throw new HttpError(400, `Field not editable in this app: ${k}`);
    body[k] = v === '' ? null : v;
  }
  if (!Object.keys(body).length) throw new HttpError(400, 'No changes to save');

  // Optimistic concurrency: Salesforce rejects the write (412) if the record changed since we read it.
  const headers = lastModified ? { 'If-Unmodified-Since': toHttpDate(lastModified) } : {};
  await sf(req, 'PATCH', `/services/data/${API}/sobjects/${sobject}/${id}`, { body, headers });
  const [rec] = await query(req, `SELECT ${readFields.join(', ')} FROM ${sobject} WHERE Id = '${id}'`);
  return rec;
}

// ---------- Local SQLite copy ----------

const orgOf = (req) => req.session.sf.user.orgId;

// Run a Salesforce read; if Salesforce is unreachable or erroring, answer from the local copy
// instead, marking the response so the page can say it is showing saved data.
async function withCacheFallback(req, res, live, cached) {
  try {
    return await live();
  } catch (err) {
    if (!(err.status >= 502)) throw err;
    const saved = cached();
    if (!saved) throw err;
    res.set('X-SFDesk-Cached', saved.syncedAt || 'unknown');
    return saved.data;
  }
}

// ---------- Lead SE filter ----------

// Find the Lead SE field on an object: by API name if configured, else by its label.
function findLeadSe(describe) {
  const f = describe.fields.find((x) => LEAD_SE_FIELD
    ? x.name.toLowerCase() === LEAD_SE_FIELD.toLowerCase()
    : /^lead\s*se$/i.test(x.label.trim()));
  return f ? { name: f.name, isUser: f.type === 'reference', rel: f.relationshipName || null } : null;
}

// Look up (once per session, falling back to the saved copy offline) which fields are Lead SE.
async function knownLeadSeFields(req) {
  if (!req.session.leadSe) {
    try {
      const describe = (o) => sf(req, 'GET', `/services/data/${API}/sobjects/${o}/describe`);
      const [acct, opp] = await Promise.all([describe('Account'), describe('Opportunity')]);
      req.session.leadSe = { Account: findLeadSe(acct), Opportunity: findLeadSe(opp) };
      store.saveSetting(orgOf(req), 'leadSe', req.session.leadSe);
    } catch (err) {
      if (!(err.status >= 502)) throw err;
      // Offline and never looked up: reads still work, only the filter itself can't run.
      return store.getSetting(orgOf(req), 'leadSe') || { offline: true };
    }
  }
  return req.session.leadSe;
}

async function leadSeFields(req) {
  const fields = await knownLeadSeFields(req);
  if (fields.offline) throw new HttpError(503, "Can't reach Salesforce to find the Lead SE field. Untick the filter to browse your saved copy.");
  if (!fields.Account && !fields.Opportunity) {
    throw new HttpError(400, 'No "Lead SE" field found on Account or Opportunity. ' +
      'Set SF_LEAD_SE_FIELD in .env to its API name (e.g. Lead_SE__c) and restart.');
  }
  return fields;
}

// The value a Lead SE field holds when it is the signed-in user: User Id for a lookup, else full name.
const leadSeValue = (req, field) => (field.isUser ? req.session.sf.user.id : String(req.session.sf.user.name));

// SOQL condition matching the signed-in user.
function leadSeIsMe(req, field) {
  return field.isUser
    ? `${field.name} = '${sfId(leadSeValue(req, field))}'`
    : `${field.name} = '${leadSeValue(req, field).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

// Fields to read for each object, plus its Lead SE field when there is one, so saved records
// carry it and the filter also works on the saved copy offline.
const withField = (base, f) => (f && !base.includes(f.name) ? [...base, f.name] : base);
const accountRead = (lse) => withField(ACCOUNT_READ, lse?.Account);
const oppRead = (lse) => withField(OPP_READ, lse?.Opportunity);

// The same test in JS, for records already loaded (SOQL text comparison ignores case).
function leadSeMatches(req, field, rec) {
  const v = rec[field.name];
  return v != null && String(v).toLowerCase() === leadSeValue(req, field).toLowerCase();
}

// ---------- My Accounts and SailPoint BOAT filters ----------

// An account is "mine" when I'm in any of these roles on it. Each is the Account field with that label
// (an "Account " prefix is optional either way) or API name; Account Owner is always OwnerId.
const MY_ACCOUNT_ROLES = ['Account Owner', 'Lead SE', 'Lead SE Manager', 'ATS', 'DSR', 'CSM', 'CSM Manager', 'Services Manager'];
const roleKey = (s) => String(s).toLowerCase().replace(/__c$/, '').replace(/[_\s]+/g, ' ').trim().replace(/^account /, '');
const isUserRef = (f) => f.type === 'reference' && (f.referenceTo || []).includes('User');
const asFilterField = (f, role) => ({ role, name: f.name, label: f.label, type: f.type, isUser: isUserRef(f),
  relationshipName: f.relationshipName || null });

function findAccountFilters(describe) {
  const fields = describe.fields;
  let mine;
  if (MY_ACCOUNT_FIELDS.length) {
    mine = MY_ACCOUNT_FIELDS.map((n) => fields.find((f) => f.name.toLowerCase() === n.toLowerCase()))
      .filter(Boolean).map((f) => asFilterField(f, f.label));
  } else {
    mine = [];
    for (const role of MY_ACCOUNT_ROLES) {
      const key = roleKey(role);
      // A User lookup beats a text field holding a name; other lookups (e.g. to Contact) can't be me.
      const f = key === 'owner' ? fields.find((x) => x.name === 'OwnerId')
        : fields.filter((x) => (roleKey(x.label) === key || roleKey(x.name) === key) && (isUserRef(x) || x.type === 'string'))
          .sort((a, b) => isUserRef(b) - isUserRef(a))[0];
      if (f && !mine.some((m) => m.name === f.name)) mine.push(asFilterField(f, role));
    }
  }
  const boatF = fields.find((f) => (BOAT_FIELD ? f.name.toLowerCase() === BOAT_FIELD.toLowerCase()
    : /^(sailpoint\s*)?boat$/i.test(f.label.trim()) || /^(sailpoint_?)?boat(__c)?$/i.test(f.name)));
  const boat = boatF && {
    ...asFilterField(boatF, 'SailPoint BOAT'),
    options: boatF.type === 'boolean' ? [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }]
      : (boatF.picklistValues || []).filter((v) => v.active).map((v) => ({ value: v.value, label: v.label || v.value })),
  };
  // The SE filter picks one Lead SE: the role field found for Lead SE (else one labelled "Lead SE").
  const seF = mine.find((m) => m.role === 'Lead SE')
    || (() => { const f = fields.find((x) => roleKey(x.label) === 'lead se' && (isUserRef(x) || x.type === 'string')); return f && asFilterField(f, 'Lead SE'); })();
  const se = seF ? { ...seF, options: [] } : null;
  return { v: 2, mine, missing: MY_ACCOUNT_FIELDS.length ? [] : MY_ACCOUNT_ROLES.filter((r) => !mine.some((m) => m.role === r)), boat, se };
}

// Looked up once per session (saved for offline use), like the Lead SE fields.
async function accountFilters(req) {
  if (req.session.acctFilters?.v !== 2) {
    try {
      const describe = await sf(req, 'GET', `/services/data/${API}/sobjects/Account/describe`);
      const found = findAccountFilters(describe);
      // A text BOAT field has no picklist; offer the values accounts actually have.
      if (found.boat && !found.boat.options.length && found.boat.type !== 'textarea') {
        const rows = await query(req, `SELECT ${found.boat.name} v FROM Account WHERE ${found.boat.name} != null ` +
          `GROUP BY ${found.boat.name} ORDER BY ${found.boat.name} LIMIT 200`).catch(() => []);
        found.boat.options = rows.map((r) => ({ value: String(r.v), label: String(r.v) }));
      }
      // The SE choices: everyone who is Lead SE on some account, A–Z.
      if (found.se) {
        const se = found.se;
        const nameCol = se.isUser && se.relationshipName ? `${se.relationshipName}.Name` : null;
        const rows = await query(req, `SELECT ${se.name} v${nameCol ? `, ${nameCol} n` : ''} FROM Account WHERE ${se.name} != null ` +
          `GROUP BY ${se.name}${nameCol ? `, ${nameCol}` : ''} LIMIT 500`).catch(() => []);
        se.options = rows.map((r) => ({ value: String(r.v), label: String(r.n ?? r.v) }))
          .sort((a, b) => a.label.localeCompare(b.label));
      }
      req.session.acctFilters = found;
      store.saveSetting(orgOf(req), 'acctFilters', found);
    } catch (err) {
      if (!(err.status >= 502)) throw err;
      return store.getSetting(orgOf(req), 'acctFilters') || { offline: true, mine: [], missing: [], boat: null, se: null };
    }
  }
  return req.session.acctFilters;
}

const filterFieldNames = (af) => [...(af.mine || []).map((f) => f.name), ...(af.boat ? [af.boat.name] : []),
  ...(af.se ? [af.se.name] : [])];
const soqlStr = (v) => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const BLANK = '__blank__';

// The signed-in user as a role field holds them: User Id for a lookup, else full name.
const meIn = (req, f) => (f.isUser ? req.session.sf.user.id : String(req.session.sf.user.name));
const mineSoql = (req, af, prefix = '') =>
  `(${af.mine.map((f) => `${prefix}${f.name} = ${f.isUser ? `'${sfId(meIn(req, f))}'` : soqlStr(meIn(req, f))}`).join(' OR ')})`;

// My BOATs: the SailPoint BOATs of my accounts, looked up once per session (saved for offline use).
async function myBoats(req, af) {
  if (!af.boat || !af.mine.length) return [];
  if (!req.session.myBoats) {
    try {
      const rows = await query(req, `SELECT ${af.boat.name} v FROM Account WHERE ${mineSoql(req, af)} AND ${af.boat.name} != null ` +
        `GROUP BY ${af.boat.name}`);
      req.session.myBoats = rows.map((r) => String(r.v)).sort();
      store.saveSetting(orgOf(req), 'myBoats', req.session.myBoats);
    } catch (err) {
      if (!(err.status >= 502)) throw err;
      return store.getSetting(orgOf(req), 'myBoats') || [];
    }
  }
  return req.session.myBoats;
}

// Which accounts a list covers, from two filters (the Accounts, Deals and My Time tabs share them):
//   boat = mine (the BOATs of my accounts; the default), all, a SailPoint BOAT value, or BLANK;
//   team = mine (I'm in any of the account's role fields; the default), team (me or anyone on my team
//          is), a team member's User Id (they are), or all.
// The older scope=mine|boats|all still works. Returns the SOQL conditions (fields on Account, or
// through `prefix`, e.g. "Account.") and the same rules for the saved copy: `groups` of { field, value }
// pairs (one of each must hold) and `match` (a picked BOAT).
async function accountFilter(req, af, prefix = '') {
  let { boat, team } = req.query;
  if (!boat && !team && req.query.scope) {
    ({ boat, team } = { mine: { boat: 'all', team: 'mine' }, boats: { boat: 'mine', team: 'all' } }[req.query.scope] || {});
  }
  boat = String(boat || 'all').slice(0, 255);
  team = String(team || 'all').slice(0, 20);
  const out = { soql: [], groups: [], match: [], boat, team };
  if (team !== 'all') {
    if (af.offline) throw new HttpError(503, "Can't reach Salesforce to find the My Accounts fields. Pick All accounts to browse your saved copy.");
    if (!af.mine.length) throw new HttpError(400, 'None of the My Accounts fields were found on Account. Set SF_MY_ACCOUNT_FIELDS in .env to their API names and restart.');
    const self = { id: req.session.sf.user.id, name: String(req.session.sf.user.name) };
    let people = [self];
    if (team !== 'mine') {
      const { members } = await myTeam(req).catch(() => ({ members: [] }));
      people = team === 'team' ? [self, ...members] : members.filter((m) => m.id === team);
      if (!people.length) throw new HttpError(400, "That person isn't on your team any more. Pick another.");
    }
    const conds = [], pairs = [];
    for (const f of af.mine) {
      const values = [...new Set(people.map((u) => (f.isUser ? sfId(u.id) : u.name)))];
      conds.push(`${prefix}${f.name} IN (${values.map(soqlStr).join(', ')})`);
      for (const v of values) pairs.push({ field: f.name, value: v });
    }
    out.soql.push(`(${conds.join(' OR ')})`);
    out.groups.push(pairs);
  }
  if (boat !== 'all' && af.boat) {
    if (boat === 'mine') {
      // No BOAT on any of my accounts: My BOAT can't narrow anything, so it covers every BOAT.
      const boats = await myBoats(req, af);
      if (boats.length) {
        out.soql.push(`${prefix}${af.boat.name} IN (${boats.map(soqlStr).join(', ')})`);
        out.groups.push(boats.map((v) => ({ field: af.boat.name, value: v })));
      }
    } else {
      out.soql.push(boatSoql(af.boat, boat, prefix));
      out.match.push({ field: af.boat.name, value: boat, type: af.boat.type, blank: boat === BLANK });
    }
  }
  return out;
}

// SOQL condition for a BOAT choice: a value, or BLANK for accounts without one.
function boatSoql(f, value, prefix = '') {
  const n = prefix + f.name;
  if (value === BLANK) return `${n} = null`;
  if (f.type === 'boolean') return `${n} = ${value === 'true'}`;
  if (f.type === 'multipicklist') return `${n} INCLUDES (${soqlStr(value)})`;
  if (['double', 'currency', 'percent', 'int'].includes(f.type) && /^-?\d+(\.\d+)?$/.test(value)) return `${n} = ${value}`;
  return `${n} = ${soqlStr(value)}`;
}

// ---------- JSON API used by the page ----------

// Simple CSRF guard: writes must carry a custom header, which other sites can't send cross-origin.
api.use((req, res, next) => {
  if (req.method !== 'GET' && req.get('X-SFDesk') !== '1') return next(new HttpError(403, 'Missing request header'));
  next();
});

api.get('/me', (req, res) => {
  const t = req.session.sf;
  res.json(t ? { connected: true, user: t.user, instanceUrl: t.instance_url, version: host.version }
    : { connected: false, cli: !!host.useCli, version: host.version });
});

api.post('/logout', wrap(async (req, res) => {
  const t = req.session.sf;
  // A CLI login belongs to the sf CLI; leave it signed in there and just forget it here.
  if (!t?.cli && (t?.refresh_token || t?.access_token)) {
    await doFetch(`${LOGIN_URL}/services/oauth2/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'token=' + encodeURIComponent(t.refresh_token || t.access_token),
    }).catch(() => {});
  }
  await host.signOut?.();
  req.session.destroy(() => res.json({ ok: true }));
}));

// The CLI's browser sign-in, for when connecting finds no CLI login (or an expired one). It opens the
// Salesforce login in the browser and returns once the user has signed in; one at a time.
let cliSignIn = null;
api.post('/cli-login', wrap(async (req, res) => {
  if (!host.useCli || !host.cliLogin) throw new HttpError(400, 'SF Desk signs in with its own Salesforce connected app here, not the Salesforce CLI.');
  cliSignIn ||= host.cliLogin().finally(() => { cliSignIn = null; });
  try { await cliSignIn; } catch (e) { throw new HttpError(400, `Salesforce sign-in didn't finish: ${e.message}`); }
  res.json({ ok: true });
}));

api.use((req, res, next) => (req.session.sf ? next() : next(new HttpError(401, 'Not connected to Salesforce'))));

api.get('/meta', wrap(async (req, res) => {
  if (req.session.meta) return res.json(req.session.meta);
  const meta = await withCacheFallback(req, res, () => loadMeta(req), () => {
    const saved = store.getSetting(orgOf(req), 'meta');
    return saved && { data: saved };
  });
  if (!res.get('X-SFDesk-Cached')) req.session.meta = meta;
  res.json(meta);
}));

async function loadMeta(req) {
  const describe = (o) => sf(req, 'GET', `/services/data/${API}/sobjects/${o}/describe`);
  const [acct, opp] = await Promise.all([describe('Account'), describe('Opportunity')]);
  const picklist = (d, name) =>
    (d.fields.find((f) => f.name === name)?.picklistValues || []).filter((v) => v.active).map((v) => v.value);
  const editable = (d, names) =>
    d.fields.filter((f) => names.includes(f.name) && f.updateable).map((f) => f.name);
  const creatable = (d, names) =>
    d.fields.filter((f) => names.includes(f.name) && f.createable).map((f) => f.name);
  const meta = {
    picklists: {
      Type: picklist(acct, 'Type'),
      Industry: picklist(acct, 'Industry'),
      StageName: picklist(opp, 'StageName'),
    },
    editable: { Account: editable(acct, ACCOUNT_FIELDS), Opportunity: editable(opp, OPP_FIELDS) },
    canCreateOpportunity: opp.createable && creatable(opp, ['Name', 'StageName', 'CloseDate']).length === 3,
  };
  store.saveSetting(orgOf(req), 'meta', meta);
  return meta;
}

// The account list returns up to this many matches; the page shows them 200 at a time.
const ACCOUNT_LIST_MAX = 5000;

api.get('/accounts', wrap(async (req, res) => {
  const where = [];
  const q = String(req.query.q || '').trim().slice(0, 80);
  if (q) where.push(`Name LIKE '%${soqlLike(q)}%'`);
  // Sales rep filter: the account owner.
  const owner = req.query.owner ? sfId(req.query.owner) : '';
  if (owner) where.push(`OwnerId = '${owner}'`);
  // A–Z by name unless sort=recent asks for most recently modified first.
  const recent = req.query.sort === 'recent';
  const af = await accountFilters(req);
  // The BOAT and team filters (see accountFilter).
  const filter = await accountFilter(req, af);
  where.push(...filter.soql);
  // Read the filter fields too, so the saved copy can apply the same filters offline.
  const fields = [...new Set(['Id', 'Name', 'Type', 'Industry', 'BillingCity', 'BillingState', 'OwnerId', 'Owner.Name', 'LastModifiedDate',
    ...filterFieldNames(af)])];
  const soql = `SELECT ${fields.join(', ')} ` +
    `FROM Account ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${recent ? 'LastModifiedDate DESC' : 'Name ASC'} LIMIT ${ACCOUNT_LIST_MAX}`;

  res.json(await withCacheFallback(req, res, async () => {
    const accounts = await query(req, soql, ACCOUNT_LIST_MAX);
    store.saveAccounts(orgOf(req), accounts);
    return accounts;
  }, () => {
    const saved = store.listAccounts(orgOf(req), {
      q,
      ownerId: owner,
      recent,
      groups: filter.groups,
      match: filter.match,
      limit: ACCOUNT_LIST_MAX,
    });
    return { data: saved.records, syncedAt: saved.syncedAt };
  }));
}));

// The sales reps (account owners) of the accounts the BOAT and team filters cover, A–Z, so the page
// can narrow the sales rep dropdown to them.
api.get('/account-filters/people', wrap(async (req, res) => {
  const af = await accountFilters(req);
  const filter = await accountFilter(req, af);
  const byLabel = (a, b) => a.label.localeCompare(b.label);
  res.json(await withCacheFallback(req, res, async () => {
    const reps = await query(req, `SELECT OwnerId v, Owner.Name n FROM Account ${filter.soql.length ? 'WHERE ' + filter.soql.join(' AND ') : ''} ` +
      'GROUP BY OwnerId, Owner.Name LIMIT 2000');
    return { reps: reps.map((r) => ({ value: String(r.v), label: String(r.n ?? r.v) })).sort(byLabel) };
  }, () => {
    // Offline: the owners of the saved accounts the filters cover.
    const saved = store.listAccounts(orgOf(req), { groups: filter.groups, match: filter.match, limit: 100000 });
    const reps = new Map();
    for (const a of saved.records) if (a.OwnerId) reps.set(a.OwnerId, a.Owner?.Name || a.OwnerId);
    return { data: { reps: [...reps].map(([value, label]) => ({ value, label })).sort(byLabel) }, syncedAt: saved.syncedAt };
  }));
}));

// Which fields the Accounts filters use, and the SailPoint BOAT choices, for the page.
api.get('/account-filters', wrap(async (req, res) => {
  const af = await accountFilters(req);
  res.json({ mine: af.mine.map(({ role, name, label }) => ({ role, name, label })), missing: af.missing,
    boat: af.boat && { name: af.boat.name, label: af.boat.label,
      options: [...af.boat.options].sort((a, b) => a.label.localeCompare(b.label)) },
    myBoats: af.offline ? (store.getSetting(orgOf(req), 'myBoats') || []) : await myBoats(req, af), offline: !!af.offline,
    team: (await myTeam(req).catch(() => ({ members: [] }))).members });
}));

api.get('/accounts/:id', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const known = await knownLeadSeFields(req);
  const lse = req.query.leadse === '1' ? await leadSeFields(req) : null;
  // Load and save every opportunity on the account, so the saved copy stays complete whichever
  // way the filter is set, then apply the Lead SE filter here.
  const onlyMine = (detail) => (lse?.Opportunity
    ? { ...detail, opportunities: detail.opportunities.filter((o) => leadSeMatches(req, lse.Opportunity, o)) }
    : detail);
  res.json(await withCacheFallback(req, res, async () => {
    const fields = [...new Set([...accountRead(known), ...filterFieldNames(await accountFilters(req))])];
    const [account] = await query(req, `SELECT ${fields.join(', ')} FROM Account WHERE Id = '${id}'`);
    if (!account) throw new HttpError(404, 'Account not found');
    const opportunities = await query(req,
      `SELECT ${oppRead(known).join(', ')} FROM Opportunity WHERE AccountId = '${id}' ORDER BY CreatedDate DESC`);
    store.saveAccountDetail(orgOf(req), account, opportunities);
    return onlyMine({ account, opportunities });
  }, () => {
    const saved = store.getAccountDetail(orgOf(req), id);
    return saved && { data: onlyMine({ account: saved.account, opportunities: saved.opportunities }), syncedAt: saved.syncedAt };
  }));
}));

api.patch('/accounts/:id', wrap(async (req, res) => {
  const rec = await updateRecord(req, 'Account', ACCOUNT_FIELDS,
    [...new Set([...accountRead(await knownLeadSeFields(req)), ...filterFieldNames(await accountFilters(req))])]);
  store.saveAccounts(orgOf(req), [rec], { replace: true });
  res.json(rec);
}));

api.patch('/opportunities/:id', wrap(async (req, res) => {
  const rec = await updateRecord(req, 'Opportunity', OPP_FIELDS, oppRead(await knownLeadSeFields(req)));
  store.saveOpportunities(orgOf(req), [rec]);
  res.json(rec);
}));

api.post('/opportunities', wrap(async (req, res) => {
  const fields = req.body?.fields || {};
  const body = { AccountId: sfId(fields.AccountId) };
  for (const k of OPP_FIELDS) if (fields[k] !== undefined && fields[k] !== '' && fields[k] !== null) body[k] = fields[k];
  for (const k of ['Name', 'StageName', 'CloseDate']) if (!body[k]) throw new HttpError(400, `${k} is required`);
  const created = await sf(req, 'POST', `/services/data/${API}/sobjects/Opportunity`, { body });
  const [rec] = await query(req, `SELECT ${oppRead(await knownLeadSeFields(req)).join(', ')} FROM Opportunity WHERE Id = '${sfId(created.id)}'`);
  store.saveOpportunities(orgOf(req), [rec]);
  res.status(201).json(rec);
}));

// ---------- Account team (Lead SE, CSM, ATS, DSR, Services Manager) ----------

// The people shown in the Account block and on an opportunity. Account fields are the My Accounts role
// fields; an opportunity uses its own field with the same label when it has one, else the account's.
const TEAM_ROLES = ['Lead SE', 'CSM', 'ATS', 'DSR', 'Services Manager'];
const teamKey = (s) => roleKey(s).replace(/^opportunity /, '').replace(/^opp /, '');
const teamRead = (f) => (f.isUser && f.relationshipName ? `${f.relationshipName}.Name` : f.name);
const teamName = (rec, f) => {
  const v = teamRead(f).split('.').reduce((x, k) => x?.[k], rec);
  return v == null || v === '' ? null : String(v);
};

async function teamFields(req) {
  if (!req.session.teamFields) {
    const af = await accountFilters(req);
    const account = Object.fromEntries(TEAM_ROLES.map((r) => [r, (af.mine || []).find((m) => m.role === r) || null]));
    const describe = await sf(req, 'GET', `/services/data/${API}/sobjects/Opportunity/describe`);
    const opportunity = Object.fromEntries(TEAM_ROLES.map((r) => {
      const f = describe.fields.filter((x) => (teamKey(x.label) === teamKey(r) || teamKey(x.name) === teamKey(r)) && (isUserRef(x) || x.type === 'string'))
        .sort((a, b) => isUserRef(b) - isUserRef(a))[0];
      return [r, f ? asFilterField(f, r) : null];
    }));
    req.session.teamFields = { account, opportunity };
  }
  return req.session.teamFields;
}

api.get('/accounts/:id/team', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const tf = await teamFields(req);
  const cols = (side) => [...new Set(Object.values(side).filter(Boolean).map(teamRead))];
  const acctCols = cols(tf.account), oppCols = cols(tf.opportunity);
  const [acct] = acctCols.length ? await query(req, `SELECT Id, ${acctCols.join(', ')} FROM Account WHERE Id = '${id}'`) : [{}];
  const opps = oppCols.length ? await query(req, `SELECT Id, ${oppCols.join(', ')} FROM Opportunity WHERE AccountId = '${id}'`) : [];
  const account = Object.fromEntries(TEAM_ROLES.map((r) => [r, tf.account[r] && acct ? teamName(acct, tf.account[r]) : null]));
  res.json({
    roles: TEAM_ROLES,
    account,
    accountFields: Object.fromEntries(TEAM_ROLES.map((r) => [r, tf.account[r]?.name || null])),
    // Per opportunity: its own value where it has the field, else the account's (marked fromAccount).
    opportunities: Object.fromEntries(opps.map((o) => [o.Id, Object.fromEntries(TEAM_ROLES.map((r) => [r,
      tf.opportunity[r] ? { name: teamName(o, tf.opportunity[r]) } : { name: account[r], fromAccount: true }]))])),
    opportunityFields: Object.fromEntries(TEAM_ROLES.map((r) => [r, tf.opportunity[r]?.name || null])),
  });
}));

// ---------- Change Rep / Change SE ----------

// Active Salesforce users whose name matches, for the Change Rep and Change SE pickers.
api.get('/users', wrap(async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 80);
  if (q.length < 2) return res.json([]);
  res.json(await query(req, `SELECT Id, Name, Title, Email FROM User WHERE IsActive = true AND UserType = 'Standard' ` +
    `AND Name LIKE '%${soqlLike(q)}%' ORDER BY Name LIMIT 25`, 25));
}));

// People with an email address whose name or email matches, for meeting attendees: active users first, then
// contacts (with their account). One entry per address.
api.get('/directory', wrap(async (req, res) => {
  const words = String(req.query.q || '').slice(0, 80).split(/\s+/).map((w) => w.replace(/[?&|!{}[\]()^~*:\\"'+\-]/g, '')).filter(Boolean);
  if (words.join('').length < 2) return res.json([]);
  const find = words.map((w) => `${w}*`).join(' AND ');
  const sosl = `FIND {${find}} IN ALL FIELDS RETURNING ` +
    `User(Name, Email, Title WHERE IsActive = true AND UserType = 'Standard' AND Email != null ORDER BY Name LIMIT 10), ` +
    `Contact(Name, Email, Title, Account.Name WHERE Email != null ORDER BY Name LIMIT 15)`;
  const data = await sf(req, 'GET', `/services/data/${API}/search?q=${encodeURIComponent(sosl)}`);
  const seen = new Set();
  const rank = (r) => r.attributes?.type === 'User' ? 0 : 1;
  res.json((data.searchRecords || []).sort((a, b) => rank(a) - rank(b)).map((r) => ({
    kind: r.attributes?.type === 'User' ? 'user' : 'contact',
    name: r.Name || '', email: String(r.Email || '').trim(), title: r.Title || '', account: r.Account?.Name || '',
  })).filter((p) => p.email && !seen.has(p.email.toLowerCase()) && seen.add(p.email.toLowerCase())));
}));

// The field each role sets on Account and Opportunity: the owner for the sales rep, the Lead SE fields for the SE.
// `name` reads the current person's name (a lookup's related Name, else the field's own text).
async function reassignFields(req, role) {
  if (role === 'rep') {
    const owner = { name: 'OwnerId', isUser: true, read: 'Owner.Name' };
    return { label: 'Sales rep', Account: owner, Opportunity: owner };
  }
  if (role !== 'se') throw new HttpError(400, 'Unknown role');
  const lse = { ...(await leadSeFields(req)) };
  // The account's Lead SE is often labelled "Account Lead SE" (Account_Lead_SE__c), which the Lead SE
  // filter's exact "Lead SE" match misses; the My Accounts role lookup finds it.
  if (!lse.Account) {
    const f = (await accountFilters(req)).mine?.find((m) => m.role === 'Lead SE');
    if (f) lse.Account = { name: f.name, isUser: f.isUser, rel: f.relationshipName };
  }
  const side = (f) => f && {
    name: f.name, isUser: f.isUser,
    read: f.isUser ? `${f.rel || (f.name.endsWith('__c') ? f.name.slice(0, -3) + '__r' : f.name.replace(/Id$/, ''))}.Name` : f.name,
  };
  return { label: 'Lead SE', Account: side(lse.Account), Opportunity: side(lse.Opportunity) };
}
const readName = (rec, f) => f.read.split('.').reduce((v, k) => v?.[k], rec) ?? null;

// The account and its open opportunities, each with who holds the role now.
async function reassignTargets(req, id, f) {
  const [account] = await query(req, `SELECT Id, Name${f.Account ? `, ${f.Account.name}, ${f.Account.read}` : ''} FROM Account WHERE Id = '${id}'`);
  if (!account) throw new HttpError(404, 'Account not found');
  const opps = await query(req, `SELECT Id, Name, StageName, CloseDate${f.Opportunity ? `, ${f.Opportunity.name}, ${f.Opportunity.read}` : ''} ` +
    `FROM Opportunity WHERE AccountId = '${id}' AND IsClosed = false ORDER BY CloseDate ASC`);
  return { account, opps };
}

api.get('/accounts/:id/reassign', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const f = await reassignFields(req, req.query.role);
  const { account, opps } = await reassignTargets(req, id, f);
  const [closed] = await query(req, `SELECT COUNT(Id) n FROM Opportunity WHERE AccountId = '${id}' AND IsClosed = true`);
  // `value` is what the field holds now (a User Id, or a name for a text field), so the page can tell
  // which records already have the person picked.
  res.json({
    label: f.label,
    account: { Id: account.Id, Name: account.Name, current: f.Account ? readName(account, f.Account) : null,
      value: f.Account ? account[f.Account.name] ?? null : null },
    accountField: !!f.Account,
    accountIsUser: !!f.Account?.isUser,
    opportunities: f.Opportunity
      ? opps.map((o) => ({ Id: o.Id, Name: o.Name, StageName: o.StageName, CloseDate: o.CloseDate,
        current: readName(o, f.Opportunity), value: o[f.Opportunity.name] ?? null }))
      : [],
    oppField: !!f.Opportunity,
    oppIsUser: !!f.Opportunity?.isUser,
    closedCount: Number(closed?.n ?? closed?.expr0 ?? 0),
  });
}));

// Set the role to the picked user on the account and every open opportunity on it, record by record,
// re-reading the open opportunities here so nothing the page didn't list is touched. Records that
// already have that user are left alone; per-record failures (e.g. no edit access) are reported.
api.post('/accounts/:id/reassign', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const f = await reassignFields(req, req.body?.role);
  const [user] = await query(req, `SELECT Id, Name FROM User WHERE Id = '${sfId(req.body?.userId)}' AND IsActive = true`);
  if (!user) throw new HttpError(400, 'That user was not found or is inactive.');
  const { account, opps } = await reassignTargets(req, id, f);
  const asked = Array.isArray(req.body?.oppIds) ? new Set(req.body.oppIds.map(sfId)) : null;
  const jobs = [];
  if (f.Account) jobs.push({ sobject: 'Account', rec: account, field: f.Account });
  if (f.Opportunity) for (const o of opps) if (!asked || asked.has(o.Id)) jobs.push({ sobject: 'Opportunity', rec: o, field: f.Opportunity });
  const updated = [], unchanged = [], failed = [];
  for (const { sobject, rec, field } of jobs) {
    const value = field.isUser ? user.Id : user.Name;
    const item = { type: sobject, Id: rec.Id, Name: rec.Name };
    const now = String(rec[field.name] || '');
    if (field.isUser ? now.slice(0, 15) === value.slice(0, 15) : now.toLowerCase() === value.toLowerCase()) { unchanged.push(item); continue; }
    try {
      await sf(req, 'PATCH', `/services/data/${API}/sobjects/${sobject}/${rec.Id}`, { body: { [field.name]: value } });
      updated.push(item);
    } catch (err) {
      if (err.status === 401) throw err;
      failed.push({ ...item, error: err.message });
    }
  }
  res.json({ label: f.label, user: { Id: user.Id, Name: user.Name }, updated, unchanged, failed });
}));

// ---------- Change Rep / Change SE for several accounts at once ----------

// Up to this many accounts per bulk change; ids go into SOQL IN lists in chunks.
const BULK_MAX = 1000, IN_CHUNK = 200;
const chunks = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, (i + 1) * n));
function bulkIds(body) {
  const ids = [...new Set((Array.isArray(body?.ids) ? body.ids : []).map(sfId))];
  if (!ids.length) throw new HttpError(400, 'Pick at least one account.');
  if (ids.length > BULK_MAX) throw new HttpError(400, `Pick at most ${BULK_MAX} accounts at a time.`);
  return ids;
}
// The picked accounts and all their open opportunities, each with who holds the role now, plus the closed count.
async function bulkTargets(req, ids, f) {
  const accounts = [], opps = [];
  let closedCount = 0;
  for (const part of chunks(ids, IN_CHUNK)) {
    const inList = part.map((id) => `'${id}'`).join(',');
    accounts.push(...await query(req, `SELECT Id, Name${f.Account ? `, ${f.Account.name}, ${f.Account.read}` : ''} FROM Account WHERE Id IN (${inList}) ORDER BY Name`, 5000));
    opps.push(...await query(req, `SELECT Id, Name, AccountId${f.Opportunity ? `, ${f.Opportunity.name}, ${f.Opportunity.read}` : ''} ` +
      `FROM Opportunity WHERE AccountId IN (${inList}) AND IsClosed = false ORDER BY CloseDate ASC`, 20000));
    const [closed] = await query(req, `SELECT COUNT(Id) n FROM Opportunity WHERE AccountId IN (${inList}) AND IsClosed = true`);
    closedCount += Number(closed?.n ?? closed?.expr0 ?? 0);
  }
  return { accounts, opps, closedCount };
}

api.post('/accounts/reassign-preview', wrap(async (req, res) => {
  const f = await reassignFields(req, req.body?.role);
  const { accounts, opps, closedCount } = await bulkTargets(req, bulkIds(req.body), f);
  res.json({
    label: f.label,
    accountField: !!f.Account, accountIsUser: !!f.Account?.isUser,
    oppField: !!f.Opportunity, oppIsUser: !!f.Opportunity?.isUser,
    accounts: accounts.map((a) => ({ Id: a.Id, Name: a.Name,
      current: f.Account ? readName(a, f.Account) : null, value: f.Account ? a[f.Account.name] ?? null : null })),
    opportunities: f.Opportunity
      ? opps.map((o) => ({ Id: o.Id, Name: o.Name, AccountId: o.AccountId, current: readName(o, f.Opportunity), value: o[f.Opportunity.name] ?? null }))
      : [],
    closedCount,
  });
}));

// Set the role to the picked user on each picked account and all of their open opportunities (re-read
// here), skipping records that already have that user. Saved 200 at a time with partial success allowed,
// so one record without edit access doesn't stop the rest; failures are reported per record.
api.post('/accounts/reassign-bulk', wrap(async (req, res) => {
  const f = await reassignFields(req, req.body?.role);
  const ids = bulkIds(req.body);
  const [user] = await query(req, `SELECT Id, Name FROM User WHERE Id = '${sfId(req.body?.userId)}' AND IsActive = true`);
  if (!user) throw new HttpError(400, 'That user was not found or is inactive.');
  const { accounts, opps } = await bulkTargets(req, ids, f);
  const jobs = [];
  if (f.Account) for (const a of accounts) jobs.push({ sobject: 'Account', rec: a, field: f.Account });
  if (f.Opportunity) for (const o of opps) jobs.push({ sobject: 'Opportunity', rec: o, field: f.Opportunity });
  const updated = [], unchanged = [], failed = [], todo = [];
  for (const job of jobs) {
    const { sobject, rec, field } = job;
    const value = field.isUser ? user.Id : user.Name;
    const item = { type: sobject, Id: rec.Id, Name: rec.Name };
    const now = String(rec[field.name] || '');
    if (field.isUser ? now.slice(0, 15) === value.slice(0, 15) : now.toLowerCase() === value.toLowerCase()) unchanged.push(item);
    else todo.push({ item, record: { attributes: { type: sobject }, id: rec.Id, [field.name]: value } });
  }
  for (const part of chunks(todo, 200)) {
    let results;
    try {
      results = await sf(req, 'PATCH', `/services/data/${API}/composite/sobjects`, { body: { allOrNone: false, records: part.map((t) => t.record) } });
    } catch (err) {
      if (err.status === 401) throw err;
      for (const t of part) failed.push({ ...t.item, error: err.message });
      continue;
    }
    part.forEach((t, i) => {
      const r = results?.[i];
      if (r?.success) updated.push(t.item);
      else failed.push({ ...t.item, error: (r?.errors || []).map((e) => e.message).join('; ') || 'Not saved' });
    });
  }
  res.json({ label: f.label, user: { Id: user.Id, Name: user.Name }, accounts: accounts.length, updated, unchanged, failed });
}));

// ---------- Deal Support ----------

// Find the Deal Support object, its lookup to Opportunity, and the fields the form can show.
// The object's plural label. Some orgs set it to the singular ("Deal Support"); add the "s" ourselves then.
function pluralLabel(d) {
  const one = String(d.label || '').trim(), many = String(d.labelPlural || '').trim();
  if (many && many.toLowerCase() !== one.toLowerCase()) return many;
  return /(s|x|ch|sh)$/i.test(one) ? one + 'es' : /[^aeiou]y$/i.test(one) ? one.slice(0, -1) + 'ies' : one + 's';
}

// What an event's WhatId points to: What.Type when Salesforce gives it, else the Id's key prefix.
const whatType = (e) => e.What?.Type || ({ '006': 'Opportunity', '001': 'Account' })[String(e.WhatId || '').slice(0, 3)] || '';

async function dealSupportMeta(req) {
  if (req.session.dealSupport) return req.session.dealSupport;
  const { sobjects } = await sf(req, 'GET', `/services/data/${API}/sobjects`);
  const obj = DEAL_SUPPORT_OBJECT
    ? sobjects.find((o) => o.name.toLowerCase() === DEAL_SUPPORT_OBJECT.toLowerCase())
    : sobjects.filter((o) => /^deal\s*supports?$/i.test(o.label.trim()) || /^deal\s*supports$/i.test(o.labelPlural.trim()))
      .sort((a, b) => b.custom - a.custom)[0];
  if (!obj) {
    throw new HttpError(404, 'No "Deal Support" object found in your org, or your user can\'t see it. ' +
      'Set SF_DEAL_SUPPORT_OBJECT in .env to its API name (e.g. Deal_Support__c) and restart.');
  }
  const d = await sf(req, 'GET', `/services/data/${API}/sobjects/${obj.name}/describe`);
  const lookups = d.fields.filter((f) => f.type === 'reference' && f.referenceTo.includes('Opportunity'));
  const opp = DEAL_SUPPORT_OPP_FIELD
    ? lookups.find((f) => f.name.toLowerCase() === DEAL_SUPPORT_OPP_FIELD.toLowerCase())
    : lookups.sort((a, b) => b.createable - a.createable)[0];
  if (!opp) {
    throw new HttpError(404, `${d.label} has no lookup to Opportunity. ` +
      'Set SF_DEAL_SUPPORT_OPP_FIELD in .env to the field that links it to an opportunity and restart.');
  }
  const shown = await dealSupportLayout(req, d.name);
  const byName = new Map(d.fields.map((f) => [f.name.toLowerCase(), f]));
  // Fields in layout (or configured) order, then the record name if the layout left it out.
  const picked = shown
    ? [...shown.map((x) => ({ f: byName.get(x.name.toLowerCase()), required: x.required, onForm: x.onForm })),
      ...d.fields.filter((f) => f.nameField).map((f) => ({ f }))]
    : d.fields.filter((f) => f.createable || f.nameField).map((f) => ({ f }));
  // Meeting Overview always holds the same text as Description of Request: the server copies it on
  // create and save, so it stays off the form.
  const textarea = (re, name) => d.fields.find((f) => f.type === 'textarea' && (f.name === name || re.test(f.label)));
  const descOfRequest = textarea(/^description of (the )?request$/i, 'Description_of_Request__c');
  const overview = descOfRequest && textarea(/^meeting overview$/i, 'Meeting_Overview__c');
  const mirror = overview?.createable && overview !== descOfRequest
    ? { from: descOfRequest.name, to: overview.name, length: overview.length || 32768, updateable: !!overview.updateable } : null;
  const fields = picked
    .filter(({ f }, i, all) => f && f.name !== opp.name && f.name !== mirror?.to && DS_TYPES.has(f.type) &&
      all.findIndex((x) => x.f === f) === i)
    .map(({ f, required, onForm = true }) => ({
      name: f.name,
      label: f.label,
      type: f.type,
      createable: f.createable && onForm,
      updateable: !!f.updateable,
      required: f.createable && onForm && f.type !== 'boolean' && (!f.nillable && !f.defaultedOnCreate ||
        (!!required && !DEAL_SUPPORT_OPTIONAL.includes(f.name.toLowerCase()) && !optionalByLabel.test(f.label))),
      length: f.length || null,
      referenceTo: f.referenceTo?.length ? f.referenceTo : null,
      relationshipName: f.type === 'reference' ? f.relationshipName || null : null,
      picklist: f.picklistValues?.length ? f.picklistValues.filter((v) => v.active).map((v) => v.value) : null,
      defaultValue: f.defaultValue ?? null,
    }));
  // Time spent is entered up front: customer-facing (meeting) time, internal (prep) time and travel time,
  // added from the object's fields when the layout leaves them off, in that order, out of "More fields".
  const timeEntry = [
    (f) => f.name === 'Meeting_Duration__c' || /customer facing time|meeting duration/i.test(f.label),
    (f) => f.name === 'Prep_Time__c' || /internal time|prep(aration)? time/i.test(f.label),
    (f) => f.name === 'Travel_Time__c' || /travel time/i.test(f.label),
  ].map((test) => d.fields.find((f) => test(f) && f.createable && ['double', 'int', 'currency', 'percent'].includes(f.type)))
    .filter(Boolean);
  for (const f of timeEntry) {
    let entry = fields.find((x) => x.name === f.name);
    if (!entry) {
      entry = { name: f.name, label: f.label, type: f.type, createable: true, updateable: !!f.updateable, required: false, length: null,
        referenceTo: null, picklist: null, defaultValue: null };
      fields.push(entry);
    }
    entry.createable = true;
    entry.timeEntry = true;
  }

  // Description of Request is always on the form, up front, even when the layout leaves it off.
  if (descOfRequest?.createable) {
    let entry = fields.find((x) => x.name === descOfRequest.name);
    if (!entry) {
      entry = { name: descOfRequest.name, label: descOfRequest.label, type: 'textarea', createable: true, updateable: !!descOfRequest.updateable,
        required: false, length: descOfRequest.length || null, referenceTo: null, picklist: null, defaultValue: null };
      fields.push(entry);
    }
    entry.createable = true;
    entry.upFront = true;
  }

  await restrictPicklists(req, d, fields);

  // New Deal Supports default Role to "SME", or "Lead SE" when I'm the opportunity's Lead SE (the form
  // asks /opportunities/:id/lead-se). Both are matched ignoring case, when the picklist has them.
  const role = fields.find((f) => f.picklist && (f.name === 'Role__c' || /^role$/i.test(f.label)));
  const roleValue = (name) => role?.picklist.find((v) => v.trim().toLowerCase() === name);
  const leadSe = roleValue('lead se'), sme = roleValue('sme');
  if (sme) role.defaultValue = sme;
  // New Deal Supports are logged after the work is done, so their Status starts as "Complete" (on the form
  // when the layout shows Status, else set on create), when the record type's picklist has it.
  const statusField = d.fields.find((f) => f.type === 'picklist' && f.createable && (f.name === 'Status__c' || /^status$/i.test(f.label)));
  const statusEntry = statusField && fields.find((f) => f.name === statusField.name);
  const complete = (statusEntry?.picklist || statusField?.picklistValues?.filter((v) => v.active).map((v) => v.value) || [])
    .find((v) => v.trim().toLowerCase() === 'complete');
  if (statusEntry && complete) statusEntry.defaultValue = complete;
  // The hours shown and totalled on an opportunity's Deal Supports list: customer-facing time and the total
  // (a formula, so usually not on the form).
  const numeric = (f) => ['double', 'int', 'currency', 'percent'].includes(f.type);
  const listHours = [
    d.fields.find((f) => numeric(f) && (f.name === 'Meeting_Duration__c' || /customer facing time|meeting duration/i.test(f.label))),
    d.fields.find((f) => numeric(f) && (f.name === 'Total_Time_Hours__c' || /^total time\b/i.test(f.label))),
  ].filter(Boolean).map((f) => ({ name: f.name, label: f.label.replace(/\s*\(hours\)\s*$/i, '') }));
  const meta = {
    object: d.name,
    label: d.label,
    labelPlural: pluralLabel(d),
    listHours,
    oppField: opp.name,
    roleDefault: role ? { field: role.name, value: sme || null, leadSe: leadSe || null, options: role.picklist } : null,
    statusDefault: complete ? { field: statusField.name, value: complete } : null,
    canCreate: d.createable && opp.createable,
    canUpdate: !!d.updateable,
    canDelete: !!d.deletable,
    oppUpdateable: !!opp.updateable,
    oppRel: opp.relationshipName || null,
    mirror,
    fields,
  };
  req.session.dealSupport = meta;
  return meta;
}

// Picklists offer only what Salesforce accepts on a new record: the values of my default record type (a
// restricted picklist refuses others), and for a dependent picklist the values allowed for each value of
// its controlling field, as dependsOn { field, valid: { value: [controller values] } } (controller values
// of a checkbox are "true" and "false"). From the UI API; if that fails, every active value stays.
async function restrictPicklists(req, d, fields) {
  const rt = (d.recordTypeInfos || []).find((r) => r.defaultRecordTypeMapping && r.available);
  const rtId = rt?.recordTypeId || '012000000000000AAA';
  let pv;
  try {
    pv = (await sf(req, 'GET', `/services/data/${API}/ui-api/object-info/${d.name}/picklist-values/${sfId(rtId)}`)).picklistFieldValues || {};
  } catch (err) {
    if (err.status === 401) throw err;
    console.warn(`Couldn't read ${d.name} picklist values for its record type: ${err.message}`);
    return;
  }
  const byName = new Map(d.fields.map((f) => [f.name, f]));
  for (const f of fields) {
    const p = f.picklist && pv[f.name];
    if (!p) continue;
    f.picklist = p.values.map((v) => v.value);
    const def = p.defaultValue?.value;
    if (def != null && f.picklist.includes(def)) f.defaultValue = def;
    else if (f.defaultValue != null && !String(f.defaultValue).split(';').every((v) => f.picklist.includes(v))) f.defaultValue = null;
    const controller = byName.get(f.name)?.controllerName;
    const ctrl = Object.entries(p.controllerValues || {});
    if (!controller || !ctrl.length) continue;
    const byIndex = new Map(ctrl.map(([value, i]) => [i, value]));
    f.dependsOn = {
      field: controller,
      valid: Object.fromEntries(p.values.map((v) => [v.value, (v.validFor || []).map((i) => byIndex.get(i)).filter((x) => x != null)])),
    };
  }
}

// The fields to show for Deal Support, as [{ name, required, onForm }]: SF_DEAL_SUPPORT_FIELDS if set,
// else the fields on the page layout for the user's default record type. Null means "all fields".
async function dealSupportLayout(req, object) {
  if (DEAL_SUPPORT_FIELDS.length) return DEAL_SUPPORT_FIELDS.map((name) => ({ name, required: false }));
  const get = async (suffix = '') => {
    try {
      return await sf(req, 'GET', `/services/data/${API}/sobjects/${object}/describe/layouts${suffix}`);
    } catch (err) {
      if (err.status === 401 || err.status >= 502) throw err;
      return null;
    }
  };
  const desc = await get();
  const mapping = desc?.recordTypeMappings?.find((m) => m.defaultRecordTypeMapping && m.available);
  let layout = (mapping && desc.layouts?.find((l) => l.id === mapping.layoutId)) || desc?.layouts?.[0];
  // Objects with record types list no layouts here; fetch the default record type's layout by its Id.
  if (!layout && mapping?.recordTypeId) layout = await get('/' + sfId(mapping.recordTypeId));
  if (!layout) return null;
  const out = [];
  for (const section of layout.editLayoutSections || []) {
    for (const row of section.layoutRows || []) {
      for (const item of row.layoutItems || []) {
        for (const c of item.layoutComponents || []) {
          if (c.type === 'Field') out.push({ name: c.value, required: item.required, onForm: item.editableForNew });
        }
      }
    }
  }
  return out.length ? out : null;
}

const dsReadFields = (meta) =>
  ['Id', 'CreatedDate', 'CreatedBy.Name', 'Owner.Name', ...meta.fields.map((f) => f.name), ...(meta.listHours || []).map((f) => f.name)]
    .filter((f, i, all) => all.indexOf(f) === i);

async function listDealSupports(req, meta, oppId, extraWhere = '') {
  // Not every custom object has an owner (master-detail children don't); retry without it.
  const run = (fields) => query(req, `SELECT ${fields.join(', ')} FROM ${meta.object} ` +
    `WHERE ${meta.oppField} = '${oppId}'${extraWhere} ORDER BY CreatedDate DESC`, 500);
  try {
    return await run(dsReadFields(meta));
  } catch (err) {
    if (err.status !== 400) throw err;
    return run(dsReadFields(meta).filter((f) => f !== 'Owner.Name'));
  }
}

api.get('/deal-supports/meta', wrap(async (req, res) => res.json(await dealSupportMeta(req))));

// Whether I'm the Lead SE on an opportunity: its own Lead SE field, else its account's. `me` is null
// when there's no such field or Salesforce can't be reached.
api.get('/opportunities/:id/lead-se', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const known = await knownLeadSeFields(req);
  const oppF = known.Opportunity, acctF = known.Account;
  if (!oppF && !acctF) return res.json({ me: null });
  const cols = [oppF?.name, acctF && `Account.${acctF.name}`].filter(Boolean);
  const [o] = await query(req, `SELECT ${cols.join(', ')} FROM Opportunity WHERE Id = '${id}'`);
  if (!o) return res.json({ me: null });
  // The opportunity's own Lead SE wins. When that field is blank, the account's Lead SE counts.
  if (oppF && o[oppF.name] != null && o[oppF.name] !== '') return res.json({ me: leadSeMatches(req, oppF, o) });
  if (acctF && o.Account) return res.json({ me: leadSeMatches(req, acctF, o.Account) });
  res.json({ me: false });
}));

// RFP Requests and TES Requests (Deal Supports of those record types) on an opportunity or its
// account, so the form can link Related TES Link and RFP Request without typing an Id. Only open ones
// are listed (see tesOpen and rfpOpen).
const RELATED_REQUESTS = [
  { key: 'tes', recordType: 'TES Request', field: 'Related_TES_Link__c', label: /^related tes link$/i },
  { key: 'rfp', recordType: 'RFP Request', field: 'RFP_Request__c', label: /^rfp request$/i },
];
const RELATED_LIMIT = 200;

// A TES Request is finished at these TES Stages, an RFP Request at these Statuses. RFP Requests with no
// Status (nearly all from 2020–21) count as open only for a year after they're made.
const TES_CLOSED_STAGES = ['completed', 'cancelled'];
const RFP_CLOSED_STATUSES = ['rfp request completed', 'closed without action', 'close loop', 'closed: no close loop', 'cancelled', 'n/a'];
const tesOpen = (stage) => !TES_CLOSED_STAGES.includes(lower(stage));
const rfpOpen = (status, createdDate) => status ? !RFP_CLOSED_STATUSES.includes(lower(status))
  : Date.parse(String(createdDate || '').replace(/\+0000$/, 'Z')) > Date.now() - 365 * 864e5;

async function relatedRequestMeta(req) {
  if (req.session.relatedReq?.v === 2) return req.session.relatedReq;
  const ds = await dealSupportMeta(req);
  const d = await sf(req, 'GET', `/services/data/${API}/sobjects/${ds.object}/describe`);
  const find = (name, re) => d.fields.find((f) => f.name === name) || d.fields.find((f) => re.test(f.label));
  const kinds = RELATED_REQUESTS.flatMap((k) => {
    const f = find(k.field, k.label);
    const rt = (d.recordTypeInfos || []).find((r) => lower(r.name) === lower(k.recordType));
    return f?.type === 'reference' && rt ? [{ key: k.key, field: f.name, label: f.label, recordType: rt.name }] : [];
  });
  const acct = d.fields.filter((f) => f.type === 'reference' && f.referenceTo?.includes('Account'))
    .sort((a, b) => (b.name === 'Account_lookup__c') - (a.name === 'Account_lookup__c'))[0];
  const date = find('Date_of_Sales_Activity__c', /^date of activity$/i);
  req.session.relatedReq = { v: 2,
    object: ds.object, oppField: ds.oppField, oppRel: ds.oppRel,
    acctField: acct?.name || null, acctRel: acct?.relationshipName || null,
    date: date?.name || null,
    stage: find('Stage__c', /^tes stage$/i)?.name || null,
    tesType: find('TES_Offering__c', /^tes type$/i)?.name || null,
    rfpType: find('RFP_Type__c', /^rfp type$/i)?.name || null,
    rfpStatus: find('Status__c', /^status$/i)?.name || null,
    kinds,
  };
  return req.session.relatedReq;
}

api.get('/opportunities/:id/related-requests', wrap(async (req, res) => {
  const oppId = sfId(req.params.id);
  const meta = await relatedRequestMeta(req);
  const empty = { tes: [], rfp: [], truncated: false };
  if (!meta.kinds.length) return res.json(empty);
  const [opp] = await query(req, `SELECT AccountId FROM Opportunity WHERE Id = '${oppId}'`);
  if (!opp) throw new HttpError(404, 'Opportunity not found');
  const sameId = (a, b) => String(a || '').slice(0, 15) === String(b || '').slice(0, 15);
  const match = [`${meta.oppField} = '${oppId}'`];
  if (opp.AccountId && meta.acctField) match.push(`${meta.acctField} = '${sfId(opp.AccountId)}'`);
  const types = meta.kinds.map((k) => `RecordType.Name = ${soqlStr(k.recordType)}`).join(' OR ');
  const cols = ['Id', 'Name', 'RecordType.Name', 'CreatedDate', meta.oppField,
    ...(meta.oppRel ? [`${meta.oppRel}.Name`] : []),
    ...(meta.acctField ? [meta.acctField] : []),
    ...(meta.acctRel ? [`${meta.acctRel}.Name`] : []),
    ...[meta.date, meta.stage, meta.tesType, meta.rfpType, meta.rfpStatus].filter(Boolean)];
  const records = await query(req, `SELECT ${[...new Set(cols)].join(', ')} FROM ${meta.object} ` +
    `WHERE (${types}) AND (${match.join(' OR ')}) ORDER BY CreatedDate DESC LIMIT ${RELATED_LIMIT}`, RELATED_LIMIT);
  const out = { ...empty, truncated: records.length >= RELATED_LIMIT };
  for (const r of records) {
    const kind = meta.kinds.find((k) => lower(r.RecordType?.Name) === lower(k.recordType));
    if (!kind || !out[kind.key]) continue;
    const rfp = kind.key === 'rfp', status = r[rfp ? meta.rfpStatus : meta.stage];
    if (rfp ? !rfpOpen(status, r.CreatedDate) : !tesOpen(status)) continue;
    const type = r[rfp ? meta.rfpType : meta.tesType];
    out[kind.key].push({
      id: r.Id, name: r.Name || r.Id,
      date: String((meta.date && r[meta.date]) || r.CreatedDate || '').slice(0, 10),
      detail: [status, type].filter(Boolean).join(' · '),
      oppName: meta.oppRel ? r[meta.oppRel]?.Name || '' : '',
      accountName: meta.acctRel ? r[meta.acctRel]?.Name || '' : '',
      sameOpp: sameId(r[meta.oppField], oppId),
    });
  }
  const byMatch = (a, b) => b.sameOpp - a.sameOpp || (b.date || '').localeCompare(a.date || '') || a.name.localeCompare(b.name);
  out.tes.sort(byMatch);
  out.rfp.sort(byMatch);
  res.json(out);
}));

api.get('/opportunities/:id/deal-supports', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const meta = await dealSupportMeta(req);
  res.json(await listDealSupports(req, meta, id));
}));

// Create a Deal Support on an opportunity from the form's fields. `extra` holds fields the server
// itself sets (e.g. the Assigned SE from My Calendar), used only when the form didn't set them.
async function createDealSupport(req, meta, oppId, fields, extra = {}) {
  if (!meta.canCreate) throw new HttpError(403, `Your Salesforce user can't create ${meta.labelPlural}.`);
  const byName = new Map(meta.fields.filter((f) => f.createable).map((f) => [f.name, f]));
  const body = { [meta.oppField]: oppId };
  for (const [k, v] of Object.entries(fields || {})) {
    if (!byName.has(k)) throw new HttpError(400, `Field not settable in this app: ${k}`);
    if (v !== '' && v !== null && v !== undefined) body[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) if (body[k] === undefined) body[k] = v;
  if (meta.statusDefault && body[meta.statusDefault.field] === undefined) body[meta.statusDefault.field] = meta.statusDefault.value;
  // Salesforce renames each Deal Support itself, but the name can't be empty.
  if (byName.has('Name') && !body.Name) body.Name = 'X';
  // The account is always the opportunity's.
  const account = [...byName.values()].find((f) => f.type === 'reference' && f.referenceTo?.includes('Account'));
  if (account) {
    const [opp] = await query(req, `SELECT AccountId FROM Opportunity WHERE Id = '${sfId(oppId)}'`);
    if (opp?.AccountId) body[account.name] = opp.AccountId;
  }
  if (meta.mirror && body[meta.mirror.from] != null) body[meta.mirror.to] = String(body[meta.mirror.from]).slice(0, meta.mirror.length);
  const missing = [...byName.values()].filter((f) => f.required && body[f.name] === undefined);
  if (missing.length) throw new HttpError(400, 'Required: ' + missing.map((f) => f.label).join(', '));
  const created = await sf(req, 'POST', `/services/data/${API}/sobjects/${meta.object}`, { body });
  const [rec] = await listDealSupports(req, meta, oppId, ` AND Id = '${sfId(created.id)}'`);
  return rec || { Id: created.id };
}

api.post('/opportunities/:id/deal-supports', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const meta = await dealSupportMeta(req);
  // mine: from Calendar, so it's mine (the user field) even when that field isn't on the form.
  const cm = req.body?.mine ? await calendarMeta(req) : null;
  const extra = cm?.userField && !cm.userField.onForm ? { [cm.userField.name]: sfId(req.session.sf.user.id) } : {};
  res.status(201).json(await createDealSupport(req, meta, id, req.body?.fields, extra));
}));

// One Deal Support with the form's fields and its opportunity, for the edit form.
api.get('/deal-supports/:id', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const meta = await dealSupportMeta(req);
  // Total hours too (a formula, not on the form), for the summary shown before the form.
  const hoursF = (await timeMeta(req).catch(() => null))?.hoursFields[0];
  const fields = [...dsReadFields(meta), meta.oppField, ...(meta.oppRel ? [`${meta.oppRel}.Name`, `${meta.oppRel}.Account.Name`] : []),
    ...(hoursF ? [hoursF.name] : [])];
  // Lookup fields are shown with the related record's name; carry on without them if one can't be read.
  const names = meta.fields.filter((f) => f.relationshipName).map((f) => `${f.relationshipName}.Name`);
  const run = (f) => query(req, `SELECT ${[...new Set(f)].join(', ')} FROM ${meta.object} WHERE Id = '${id}'`);
  const [rec] = await run([...fields, ...names]).catch((err) => {
    if (err.status !== 400) throw err;
    return run(fields);
  });
  if (!rec) throw new HttpError(404, `${meta.label} not found.`);
  const opp = meta.oppRel && rec[meta.oppRel];
  res.json({ record: rec, opportunity: rec[meta.oppField]
    ? { Id: rec[meta.oppField], Name: opp?.Name || rec[meta.oppField], Account: { Name: opp?.Account?.Name || '' } } : null,
    description: meta.mirror ? rec[meta.mirror.from] ?? null : null,
    hours: hoursF ? { value: rec[hoursF.name] ?? null, unit: hoursF.unit } : null });
}));

// Save changes to a Deal Support from the edit form: the form's fields (null clears one). Its opportunity stays:
// to move one, remove it and create a new one.
api.patch('/deal-supports/:id', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const meta = await dealSupportMeta(req);
  if (!meta.canUpdate) throw new HttpError(403, `Your Salesforce user can't edit ${meta.labelPlural}.`);
  const byName = new Map(meta.fields.filter((f) => f.createable && f.updateable).map((f) => [f.name, f]));
  const body = {};
  for (const [k, v] of Object.entries(req.body?.fields || {})) {
    const f = byName.get(k);
    if (!f) throw new HttpError(400, `Field not editable in this app: ${k}`);
    if ((v === '' || v == null) && f.required) throw new HttpError(400, `Required: ${f.label}`);
    body[k] = v === '' || v === undefined ? null : v;
  }
  if (meta.mirror?.updateable && meta.mirror.from in body) {
    body[meta.mirror.to] = body[meta.mirror.from] == null ? null : String(body[meta.mirror.from]).slice(0, meta.mirror.length);
  }
  if (Object.keys(body).length) await sf(req, 'PATCH', `/services/data/${API}/sobjects/${meta.object}/${id}`, { body });
  res.json({ ok: true });
}));

// Delete a Deal Support in Salesforce, and forget any calendar event it was created from.
api.delete('/deal-supports/:id', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const meta = await dealSupportMeta(req);
  if (!meta.canDelete) throw new HttpError(403, `Your Salesforce user can't delete ${meta.labelPlural}.`);
  await sf(req, 'DELETE', `/services/data/${API}/sobjects/${meta.object}/${id}`);
  store.unlinkDealSupport(orgOf(req), id);
  res.json({ ok: true });
}));

// ---------- Notes and Next Steps on an opportunity ----------
// Notes are Salesforce's notes (ContentNote, linked to the opportunity by a ContentDocumentLink), edited as a
// title and plain text. Next Steps are its "Most Recent NEXT STEP" field's history (see nextStepMeta).

// Base64 of a string's UTF-8 bytes (JavaScriptCore has neither btoa nor Buffer).
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function base64Utf8(s) {
  const b = [];
  for (const c of s) {
    const p = c.codePointAt(0);
    if (p < 0x80) b.push(p);
    else if (p < 0x800) b.push(0xc0 | p >> 6, 0x80 | p & 63);
    else if (p < 0x10000) b.push(0xe0 | p >> 12, 0x80 | p >> 6 & 63, 0x80 | p & 63);
    else b.push(0xf0 | p >> 18, 0x80 | p >> 12 & 63, 0x80 | p >> 6 & 63, 0x80 | p & 63);
  }
  let out = '';
  for (let i = 0; i < b.length; i += 3) {
    const n = b[i] << 16 | (b[i + 1] ?? 0) << 8 | (b[i + 2] ?? 0);
    out += B64[n >> 18 & 63] + B64[n >> 12 & 63] + (i + 1 < b.length ? B64[n >> 6 & 63] : '=') + (i + 2 < b.length ? B64[n & 63] : '=');
  }
  return out;
}
// A note's content is HTML: plain text goes in one paragraph per line, and comes back out the same way
// (formatting added in Salesforce is dropped when the note is edited here).
const escHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const noteHtml = (text) => text.replace(/\r/g, '').split('\n').map((l) => `<p>${escHtml(l)}</p>`).join('');
const noteText = (html) => String(html || '')
  .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h[1-6])>/gi, '\n').replace(/<li[^>]*>/gi, '• ').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&').replace(/\n+$/, '');

// The title and text from the dialog, checked: a title is required.
function titleAndText(body) {
  const title = String(body?.title ?? '').trim(), text = String(body?.text ?? '');
  if (!title) throw new HttpError(400, 'Give it a title.');
  if (title.length > 255) throw new HttpError(400, 'The title can be at most 255 characters.');
  return { title, text };
}
const myUserId = (req) => req.session.sf?.user?.id || '';

// The note, if it's linked to this opportunity (so only its notes are read or changed here).
async function linkedNote(req, oppId, noteId) {
  const [link] = await query(req, `SELECT ContentDocumentId FROM ContentDocumentLink WHERE LinkedEntityId = '${oppId}' AND ContentDocumentId = '${noteId}'`);
  if (!link) throw new HttpError(404, 'That note isn\'t on this opportunity.');
}
const noteRow = (req, n) => ({ Id: n.Id, title: n.Title || '', text: n.TextPreview || '', by: n.Owner?.Name || n.CreatedBy?.Name || '',
  modified: n.LastModifiedDate || null, mine: n.OwnerId === myUserId(req) });

api.get('/opportunities/:id/notes', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const links = await query(req, `SELECT ContentDocumentId FROM ContentDocumentLink WHERE LinkedEntityId = '${id}' AND ContentDocument.FileType = 'SNOTE'`);
  const ids = links.map((l) => `'${sfId(l.ContentDocumentId)}'`);
  const notes = ids.length ? await query(req, `SELECT Id, Title, TextPreview, OwnerId, Owner.Name, CreatedBy.Name, LastModifiedDate FROM ContentNote
    WHERE Id IN (${ids.join(',')}) ORDER BY LastModifiedDate DESC`) : [];
  res.json({ records: notes.map((n) => noteRow(req, n)) });
}));

api.get('/opportunities/:id/notes/:noteId', wrap(async (req, res) => {
  const id = sfId(req.params.id), noteId = sfId(req.params.noteId);
  await linkedNote(req, id, noteId);
  const [n] = await query(req, `SELECT Id, Title, TextPreview, OwnerId, Owner.Name, CreatedBy.Name, LastModifiedDate FROM ContentNote WHERE Id = '${noteId}'`);
  if (!n) throw new HttpError(404, 'Note not found.');
  const html = await sf(req, 'GET', `/services/data/${API}/sobjects/ContentNote/${noteId}/Content`, { raw: true });
  res.json({ ...noteRow(req, n), text: noteText(html) });
}));

api.post('/opportunities/:id/notes', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const { title, text } = titleAndText(req.body);
  const note = await sf(req, 'POST', `/services/data/${API}/sobjects/ContentNote`, { body: { Title: title, Content: base64Utf8(noteHtml(text)) } });
  try {
    await sf(req, 'POST', `/services/data/${API}/sobjects/ContentDocumentLink`,
      { body: { ContentDocumentId: note.id, LinkedEntityId: id, ShareType: 'V', Visibility: 'AllUsers' } });
  } catch (err) {
    await sf(req, 'DELETE', `/services/data/${API}/sobjects/ContentDocument/${sfId(note.id)}`).catch(() => {});
    throw err;
  }
  res.status(201).json({ Id: note.id });
}));

api.patch('/opportunities/:id/notes/:noteId', wrap(async (req, res) => {
  const id = sfId(req.params.id), noteId = sfId(req.params.noteId);
  const { title, text } = titleAndText(req.body);
  await linkedNote(req, id, noteId);
  await sf(req, 'PATCH', `/services/data/${API}/sobjects/ContentNote/${noteId}`, { body: { Title: title, Content: base64Utf8(noteHtml(text)) } });
  res.json({ ok: true });
}));

api.delete('/opportunities/:id/notes/:noteId', wrap(async (req, res) => {
  const id = sfId(req.params.id), noteId = sfId(req.params.noteId);
  await linkedNote(req, id, noteId);
  await sf(req, 'DELETE', `/services/data/${API}/sobjects/ContentDocument/${noteId}`);
  res.json({ ok: true });
}));

// The opportunity's next step: a field reps update (e.g. weekly), and a history object Salesforce adds a
// record to on each change (Opportunity, the step, who entered it). SF_NEXT_STEP_FIELD and
// SF_NEXT_STEP_HISTORY name them when they differ from Kerry's org. Null when the org has neither.
const NEXT_STEP_FIELD = env.SF_NEXT_STEP_FIELD || 'Most_Recent_NEXT_STEP__c';
const NEXT_STEP_HISTORY = env.SF_NEXT_STEP_HISTORY || 'Most_Recent__c';
async function nextStepMeta(req) {
  if (req.session.nextStep !== undefined) return req.session.nextStep;
  const read = (o) => sf(req, 'GET', `/services/data/${API}/sobjects/${o}/describe`).catch((err) => { if (err.status === 401) throw err; return null; });
  const [opp, hist] = await Promise.all([read('Opportunity'), read(NEXT_STEP_HISTORY)]);
  const field = opp?.fields.find((f) => f.name === NEXT_STEP_FIELD);
  const hf = hist?.fields || [];
  const oppRef = hf.find((f) => f.type === 'reference' && f.referenceTo?.includes('Opportunity'));
  const text = hf.find((f) => f.custom && (f.type === 'textarea' || f.type === 'string') && /next step/i.test(f.label));
  req.session.nextStep = field || (oppRef && text) ? {
    label: field?.label || 'Next Step',
    field: field ? { name: field.name, updateable: !!field.updateable, length: field.length || 255 } : null,
    history: oppRef && text ? { object: hist.name, oppField: oppRef.name, textField: text.name } : null,
  } : null;
  return req.session.nextStep;
}

// The next steps entered on an opportunity, newest first, and whether this user can add one.
api.get('/opportunities/:id/next-steps', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const m = await nextStepMeta(req);
  if (!m) throw new HttpError(404, 'This org has no next step field on opportunities.');
  let records = [];
  if (m.history) {
    const h = m.history;
    records = (await query(req, `SELECT Id, ${h.textField}, CreatedBy.Name, CreatedDate FROM ${h.object}
      WHERE ${h.oppField} = '${id}' ORDER BY CreatedDate DESC LIMIT 500`, 500))
      .map((r) => ({ Id: r.Id, text: r[h.textField] || '', by: r.CreatedBy?.Name || '', date: r.CreatedDate || null }));
  } else if (m.field) {
    const [o] = await query(req, `SELECT ${m.field.name}, LastModifiedBy.Name, LastModifiedDate FROM Opportunity WHERE Id = '${id}'`);
    if (o?.[m.field.name]) records = [{ Id: id, text: o[m.field.name], by: o.LastModifiedBy?.Name || '', date: o.LastModifiedDate || null }];
  }
  res.json({ label: m.label, canCreate: !!m.field?.updateable, maxLength: m.field?.length || null, records });
}));

// A new next step: sets the opportunity's next step field (Salesforce records it in the history).
api.post('/opportunities/:id/next-steps', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const m = await nextStepMeta(req);
  if (!m?.field?.updateable) throw new HttpError(403, `Your Salesforce user can't change the opportunity's ${m?.label || 'next step'}.`);
  const text = String(req.body?.text ?? '').trim();
  if (!text) throw new HttpError(400, 'Write the next step.');
  if (text.length > m.field.length) throw new HttpError(400, `The next step can be at most ${m.field.length} characters.`);
  await sf(req, 'PATCH', `/services/data/${API}/sobjects/Opportunity/${id}`, { body: { [m.field.name]: text } });
  res.status(201).json({ ok: true });
}));


// Move My Time: my Deal Supports (Assigned SE = me) on an opportunity (open or closed), and the other open
// opportunities on the same account they can be moved to. Only the opportunity lookup changes; the account lookup stays.
async function myTimeOn(req, oppId) {
  const ds = await dealSupportMeta(req);
  const tm = await timeMeta(req);
  const by = tm.userFields[0], hours = tm.hoursFields[0], date = tm.dateFields[0];
  const [opp] = await query(req, `SELECT Id, Name, AccountId, Account.Name, IsClosed FROM Opportunity WHERE Id = '${oppId}'`);
  if (!opp) throw new HttpError(404, 'Opportunity not found');
  const records = await query(req, `SELECT ${[...new Set(['Id', 'Name', date.name, hours.name])].join(', ')} FROM ${ds.object} ` +
    `WHERE ${ds.oppField} = '${oppId}' AND ${by.name} = '${sfId(req.session.sf.user.id)}' ORDER BY ${date.name} DESC NULLS LAST`, 2000);
  // Everyone else's on this opportunity stay; counted only so the page can say so.
  const others = await sf(req, 'GET', `/services/data/${API}/query?q=${encodeURIComponent(`SELECT COUNT() FROM ${ds.object} ` +
    `WHERE ${ds.oppField} = '${oppId}' AND (${by.name} != '${sfId(req.session.sf.user.id)}' OR ${by.name} = null)`)}`)
    .then((r) => r.totalSize, () => null);
  return { ds, opp, by, hours, date, records, others };
}

// My Deal Supports' hours on an opportunity (the same records as Move My Time), for its page's total.
api.get('/opportunities/:id/my-hours', wrap(async (req, res) => {
  const { ds, by, hours, records } = await myTimeOn(req, sfId(req.params.id));
  res.json({ labelPlural: ds.labelPlural, mineLabel: by.label, hoursLabel: hours.label, hoursUnit: hours.unit,
    hours: records.map((r) => r[hours.name] ?? null) });
}));

// My Deal Supports' hours on each of an account's opportunities, for its opportunities list: { oppId: [hours] }.
api.get('/accounts/:id/my-hours', wrap(async (req, res) => {
  const acctId = sfId(req.params.id);
  const ds = await dealSupportMeta(req), tm = await timeMeta(req);
  const by = tm.userFields[0], hours = tm.hoursFields[0];
  if (!ds.oppRel) throw new HttpError(400, `${ds.label} has no opportunity relationship to read the account through.`);
  const records = await query(req, `SELECT ${ds.oppField}, ${hours.name} FROM ${ds.object} ` +
    `WHERE ${ds.oppRel}.AccountId = '${acctId}' AND ${by.name} = '${sfId(req.session.sf.user.id)}'`, 10000);
  const byOpp = {};
  for (const r of records) (byOpp[r[ds.oppField]] ||= []).push(r[hours.name] ?? null);
  res.json({ labelPlural: ds.labelPlural, mineLabel: by.label, hoursLabel: hours.label, hoursUnit: hours.unit, byOpp });
}));

api.get('/opportunities/:id/move-time', wrap(async (req, res) => {
  const { ds, opp, by, hours, date, records, others } = await myTimeOn(req, sfId(req.params.id));
  const targets = opp.AccountId ? await query(req, 'SELECT Id, Name, StageName, CloseDate FROM Opportunity ' +
    `WHERE AccountId = '${sfId(opp.AccountId)}' AND IsClosed = false AND Id != '${opp.Id}' ORDER BY CloseDate ASC`) : [];
  res.json({
    label: ds.label, labelPlural: ds.labelPlural, canMove: ds.canUpdate && ds.oppUpdateable,
    from: { Id: opp.Id, Name: opp.Name, IsClosed: opp.IsClosed, accountName: opp.Account?.Name || '' },
    mineLabel: by.label, hoursUnit: hours.unit, others,
    records: records.map((r) => ({ Id: r.Id, Name: r.Name, date: String(r[date.name] || '').slice(0, 10), hours: r[hours.name] ?? null })),
    targets,
  });
}));

// Move my Deal Supports from one opportunity to another open one on the same account. `ids` are the
// ones the page showed when asking; only those still mine and still on fromOppId move.
api.post('/deal-supports/move', wrap(async (req, res) => {
  const fromId = sfId(req.body?.fromOppId), toId = sfId(req.body?.toOppId);
  if (fromId === toId) throw new HttpError(400, 'Pick a different opportunity to move to.');
  const { ds, opp, records } = await myTimeOn(req, fromId);
  if (!ds.canUpdate || !ds.oppUpdateable) throw new HttpError(403, `Your Salesforce user can't change the opportunity on ${ds.labelPlural}.`);
  const [to] = await query(req, `SELECT Id, Name, AccountId, IsClosed FROM Opportunity WHERE Id = '${toId}'`);
  if (!to) throw new HttpError(404, 'Opportunity to move to not found');
  if (to.IsClosed) throw new HttpError(400, `"${to.Name}" is closed. Pick an open opportunity.`);
  if (!opp.AccountId || to.AccountId !== opp.AccountId) throw new HttpError(400, `"${to.Name}" is on a different account.`);
  const asked = Array.isArray(req.body?.ids) ? new Set(req.body.ids.map(sfId)) : null;
  const moving = records.filter((r) => !asked || asked.has(r.Id));
  const moved = [], failed = [];
  for (const r of moving) {
    try {
      await sf(req, 'PATCH', `/services/data/${API}/sobjects/${ds.object}/${sfId(r.Id)}`, { body: { [ds.oppField]: to.Id } });
      moved.push({ Id: r.Id, Name: r.Name });
    } catch (err) {
      if (err.status === 401) throw err;
      failed.push({ Id: r.Id, Name: r.Name, error: err.message });
    }
  }
  res.json({ to: { Id: to.Id, Name: to.Name }, moved, failed });
}));

// ---------- Pipeline dashboard ----------

// Every open opportunity on the accounts the BOAT and team filters cover (see accountFilter), for the
// Deals tab, the same choice as the Accounts tab. The page applies the sales rep filter (the account owner).
// The page leaves out hidden records and does the totals.
// The Deals tab's ACV / TCV choice totals these.
const PIPELINE_VALUES = ['SP_SaaS_Total_ACV__c', 'SaaS_TCV__c'];
const PIPELINE_READ = ['Id', 'Name', 'AccountId', 'Account.Name', 'StageName', 'Type', 'Amount', ...PIPELINE_VALUES, 'CloseDate',
  'Probability', 'ForecastCategoryName', 'IsClosed', 'Owner.Name', 'Account.OwnerId', 'Account.Owner.Name', 'LastModifiedDate'];
// Deals and My Team leave out renewals (exactly this Type; "Renewal with Upsell" stays). Blank Types stay too.
const SKIP_TYPE = 'Renewal';
const NOT_SKIPPED = `Type != '${SKIP_TYPE}'`;

// ?status=won or lost: the deals closed at that stage instead, since the start of last fiscal year
// (fiscal years start Feb 1).
const CLOSED_STAGES = { won: '100-Won', lost: '999-Lost' };
const lastFyStart = () => {
  const d = new Date();
  return `${d.getFullYear() - (d.getMonth() >= 1 ? 1 : 2)}-02-01`;
};

api.get('/pipeline', wrap(async (req, res) => {
  const known = await knownLeadSeFields(req);
  const af = await accountFilters(req);
  const filter = await accountFilter(req, af, 'Account.');
  const stage = CLOSED_STAGES[req.query.status] || '', from = stage ? lastFyStart() : '';
  const where = [stage ? `StageName = '${stage}' AND CloseDate >= ${from}` : 'IsClosed = false', NOT_SKIPPED, ...filter.soql];
  const run = (fields) => query(req, `SELECT ${withField(fields, known.Opportunity).join(', ')} FROM Opportunity ` +
    `WHERE ${where.join(' AND ')} ORDER BY CloseDate ${stage ? 'DESC' : 'ASC'}`, stage ? 20000 : 5000);
  res.json(await withCacheFallback(req, res, async () => {
    let opportunities;
    try {
      opportunities = await run(PIPELINE_READ);
    } catch (err) {
      // Forecast category and the SaaS values can be switched off or hidden by field security; carry on without them.
      if (err.status !== 400) throw err;
      opportunities = await run(PIPELINE_READ.filter((f) => f !== 'ForecastCategoryName' && !PIPELINE_VALUES.includes(f)));
    }
    store.saveOpportunities(orgOf(req), opportunities, { merge: true });
    return { opportunities, from };
  }, () => {
    const saved = store.listOpenOpportunities(orgOf(req), { groups: filter.groups, match: filter.match, stage, from });
    return { data: { opportunities: saved.records.filter((o) => o.Type !== SKIP_TYPE), from }, syncedAt: saved.syncedAt };
  }));
}));

// ---------- My Time ----------

// Time is logged as Deal Supports. The fields holding the activity date, the time spent and the
// person who did it are picked from the object's fields (SF_TIME_DATE_FIELD, SF_TIME_HOURS_FIELD and
// SF_TIME_USER_FIELD pin them); the page can switch to any of the other candidates it is sent.
const TIME_DATE_FIELD = env.SF_TIME_DATE_FIELD || '';
const TIME_HOURS_FIELD = env.SF_TIME_HOURS_FIELD || '';
const TIME_USER_FIELD = env.SF_TIME_USER_FIELD || '';
// Without those settings these fields are the defaults when the object has them (Kerry's org);
// otherwise the best candidate by record count is picked.
const TIME_USER_DEFAULT = TIME_USER_FIELD || 'Regional_SE_IDN__c';
const TIME_HOURS_DEFAULT = TIME_HOURS_FIELD || 'Total_Time_Hours__c';
const TIME_DATE_DEFAULT = TIME_DATE_FIELD || 'Date_of_Sales_Activity__c';

// Highest score first; fields scoring 0 aren't offered.
const pickFields = (fields, score, pinned, max = 8) => {
  const ranked = fields.map((f) => ({ f, s: pinned && f.name.toLowerCase() === pinned.toLowerCase() ? 100 : score(f) }))
    .filter((x) => x.s > 0).sort((a, b) => b.s - a.s).map((x) => x.f);
  return ranked.slice(0, max);
};

// Reorder candidates by how many of my records fill them (most first, score breaking ties), dropping
// the empty ones unless all are empty. A pinned field stays first. Counts that fail leave the order as is.
function byCount(fields, counts, pinned) {
  if (!counts) return fields;
  const withCount = fields.map((f, i) => ({ f, i, n: counts[i] ?? -1 }));
  const isPinned = (f) => pinned && f.name.toLowerCase() === pinned.toLowerCase();
  const filled = withCount.filter((x) => x.n !== 0 || isPinned(x.f));
  return (filled.length ? filled : withCount)
    .sort((a, b) => isPinned(b.f) - isPinned(a.f) || b.n - a.n || a.i - b.i)
    .map((x) => ({ ...x.f, count: x.n >= 0 ? x.n : null }));
}

// What a time field is measured in: numbers are hours unless the field says minutes; text is parsed.
function timeUnit(f) {
  if (!['double', 'int'].includes(f.type)) return 'text';
  const words = `${f.label} ${f.name}`;
  if (/minute|\bmins?\b/i.test(words)) return 'minutes';
  if (!/hour|hrs/i.test(words) && /minute/i.test(f.inlineHelpText || '') && !/hour/i.test(f.inlineHelpText || '')) return 'minutes';
  return 'hours';
}

async function timeMeta(req) {
  if (req.session.timeMeta) return req.session.timeMeta;
  const ds = await dealSupportMeta(req);
  const d = await sf(req, 'GET', `/services/data/${API}/sobjects/${ds.object}/describe`);
  const opp = d.fields.find((f) => f.name === ds.oppField);
  const text = (f) => `${f.label} ${f.name}`;

  const dates = pickFields(d.fields.filter((f) => f.type === 'date' || f.type === 'datetime'), (f) =>
    f.name === 'Date_of_Sales_Activity__c' ? 10
      : /activity/i.test(text(f)) && /date/i.test(text(f)) ? 8
      : f.custom && f.type === 'date' ? 5
      : f.name === 'CreatedDate' ? 2 : 0, TIME_DATE_DEFAULT);
  // Hours: numeric or text fields named like time spent; never rates, costs or amounts.
  const hourCands = pickFields(d.fields.filter((f) => ['double', 'int', 'picklist', 'string'].includes(f.type) &&
    !/\brate\b|usd|\bcost|price|amount|revenue|percent|\$/i.test(text(f))), (f) => {
    const t = text(f), num = ['double', 'int'].includes(f.type) ? 0.5 : 0;
    if (/total/i.test(t) && /hour|hrs|time/i.test(t)) return 9 + num;
    if (f.name === 'Meeting_Duration__c') return 8 + num;
    if (/hour|hrs/i.test(t)) return 6 + num;
    if (/duration|time spent|minutes|customer facing time|prep time|travel time|effort/i.test(t)) return 4 + num;
    return 0;
  }, TIME_HOURS_DEFAULT, 20);
  // Mine: every user lookup, ranked by how many records have me in it.
  const userCands = pickFields(d.fields.filter((f) => f.type === 'reference' && f.referenceTo?.includes('User') && f.name !== 'LastModifiedById'), (f) =>
    f.custom && /assigned\s*se\b/i.test(f.label) ? 10
      : f.custom && /\bSE\b|sales engineer|engineer|consultant|resource|assigned|performed|specialist/i.test(f.label) ? 9
      : f.name === 'OwnerId' ? 7
      : f.custom ? 5
      : f.name === 'CreatedById' ? 3 : 0, TIME_USER_DEFAULT, 40);
  if (!hourCands.length) {
    throw new HttpError(404, `No hours or duration field found on ${d.label}. ` +
      'Set SF_TIME_HOURS_FIELD in .env to the field that holds the time spent and restart.');
  }
  if (!userCands.length) throw new HttpError(404, `No user lookup found on ${d.label} to tell which records are yours.`);
  const me = sfId(req.session.sf.user.id);
  const total = (soql) => sf(req, 'GET', `/services/data/${API}/query?q=${encodeURIComponent(soql)}`);
  const userCounts = await Promise.all(userCands.map((f) =>
    total(`SELECT COUNT() FROM ${d.name} WHERE ${f.name} = '${me}'`).then((r) => r.totalSize, () => -1)));
  const users = byCount(userCands, userCounts, TIME_USER_DEFAULT).slice(0, 8);
  // How many of my records (by the top user field) have each hours field filled.
  const hourCounts = await total(`SELECT ${hourCands.map((f, i) => `COUNT(${f.name}) c${i}`).join(', ')} ` +
    `FROM ${d.name} WHERE ${users[0].name} = '${me}'`)
    .then((r) => hourCands.map((f, i) => r.records[0]?.['c' + i] ?? -1), () => null);
  const hours = byCount(hourCands, hourCounts, TIME_HOURS_DEFAULT).slice(0, 8);
  const role = d.fields.find((f) => f.name === 'Role__c') || d.fields.find((f) => /^role$/i.test(f.label));
  // "Owner ID" reads better as "Owner".
  const info = (f) => ({ name: f.name, label: f.type === 'reference' ? f.label.replace(/\s+ID$/, '') : f.label, type: f.type, count: f.count ?? null });

  const meta = {
    object: d.name,
    label: d.label,
    labelPlural: pluralLabel(d),
    oppField: ds.oppField,
    oppRel: opp?.relationshipName || null,
    roleField: role?.name || null,
    dateFields: dates.length ? dates.map(info) : [{ name: 'CreatedDate', label: 'Created Date', type: 'datetime' }],
    hoursFields: hours.map((f) => ({ ...info(f), unit: timeUnit(f) })),
    userFields: users.map((f) => ({ ...info(f), rel: f.relationshipName || null })),
  };
  req.session.timeMeta = meta;
  return meta;
}

// My team: the active people on my Default Opportunity Team and Default Account Team (the "Team" in my
// Salesforce settings). When both are empty, the people who share my manager.
async function myTeam(req) {
  if (req.session.myTeam) return req.session.myTeam;
  try { return await findMyTeam(req); } catch (err) {
    // Offline: the team as last looked up.
    if (!(err.status >= 502)) throw err;
    return store.getSetting(orgOf(req), 'myTeam') || { source: null, members: [] };
  }
}
async function findMyTeam(req) {
  const me = sfId(req.session.sf.user.id);
  const ids = async (soql) => (await query(req, soql).catch(() => [])).map((r) => r.UserId);
  const listed = [...new Set([
    ...await ids(`SELECT UserId FROM UserTeamMember WHERE OwnerId = '${me}'`),
    ...await ids(`SELECT UserId FROM UserAccountTeamMember WHERE OwnerId = '${me}'`),
  ])].filter((id) => id !== me);
  let source = 'settings', members = [];
  if (listed.length) {
    members = await query(req, `SELECT Id, Name FROM User WHERE Id IN (${listed.map((id) => `'${sfId(id)}'`).join(', ')}) ` +
      'AND IsActive = true ORDER BY Name');
  }
  if (!members.length) {
    source = 'manager';
    const [mine] = await query(req, `SELECT ManagerId, Manager.Name FROM User WHERE Id = '${me}'`);
    if (mine?.ManagerId) {
      members = await query(req, `SELECT Id, Name FROM User WHERE ManagerId = '${sfId(mine.ManagerId)}' ` +
        `AND IsActive = true AND Id != '${me}' ORDER BY Name`);
    }
  }
  const team = { source, members: members.map((u) => ({ id: u.Id, name: u.Name })).sort((a, b) => a.name.localeCompare(b.name)) };
  req.session.myTeam = team;
  store.saveSetting(orgOf(req), 'myTeam', team);
  return team;
}

// Every Deal Support where any of the user fields is me (or my team, or one of them), across all
// opportunities, newest first. The page does the totals by week, period and opportunity.
api.get('/my-time', wrap(async (req, res) => {
  const userId = sfId(req.session.sf.user.id);
  const who = String(req.query.who || 'me').slice(0, 20);
  // Saved per person, so the last copy can be shown when Salesforce can't be reached.
  const kind = 'myTime:all' + (who === 'me' ? '' : ':' + who);
  res.json(await withCacheFallback(req, res, async () => {
    const tm = await timeMeta(req);
    const team = await myTeam(req).catch(() => ({ source: null, members: [] }));
    const af = await accountFilters(req).catch(() => null);
    const people = who === 'me' ? [userId]
      : who === 'team' ? [userId, ...team.members.map((m) => m.id)]
      : team.members.some((m) => m.id === who) ? [who] : [userId];
    const fields = ['Id', 'Name', ...tm.dateFields.map((f) => f.name), ...tm.hoursFields.map((f) => f.name), tm.oppField,
      ...(tm.oppRel ? [`${tm.oppRel}.Name`, `${tm.oppRel}.AccountId`, `${tm.oppRel}.Account.Name`, `${tm.oppRel}.StageName`,
        // For the page's BOAT and sales rep filters.
        `${tm.oppRel}.Account.OwnerId`, `${tm.oppRel}.Account.Owner.Name`, ...(af?.boat ? [`${tm.oppRel}.Account.${af.boat.name}`] : [])] : []),
      ...(tm.roleField ? [tm.roleField] : []), ...tm.userFields.flatMap((f) => [f.name, ...(f.rel ? [`${f.rel}.Name`] : [])])]
      .filter((f, i, all) => all.indexOf(f) === i);
    const records = await query(req, `SELECT ${fields.join(', ')} FROM ${tm.object} ` +
      // A record counts when the person is in any of the user fields (Assigned SE, Owner...).
      `WHERE (${tm.userFields.map((f) => `${f.name} IN (${people.map((id) => `'${sfId(id)}'`).join(', ')})`).join(' OR ')}) ORDER BY ${tm.dateFields[0].name} DESC NULLS LAST`,
      10000 * people.length);
    const out = { ...tm, people, boatField: af?.boat?.name || null, who: people.length > 1 ? 'team' : people[0] === userId ? 'me' : people[0],
      team, records };
    store.saveSetting(orgOf(req), kind, out);
    return out;
  }, () => {
    const saved = store.getSetting(orgOf(req), kind);
    return saved && { data: saved };
  }));
}));

// ---------- My Team ----------

// Me and my team side by side for one date range: Deal Support hours by kind (Internal, Customer Facing,
// Travel, Total), counted for the person in the Assigned SE field and dated by Date of Activity, and the
// ACV and TCV of the opportunities won (closed in the range) where each is the Lead SE.
// all=1: everyone in the records this user can see, instead of me and my team.
const addDaysIso = (s, n) => new Date(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10) + n)).toISOString().slice(0, 10);
const TEAM_HOURS = [
  ['internal', (f) => f.name === 'Prep_Time__c' || /internal time|prep(aration)? time/i.test(f.label)],
  ['customer', (f) => f.name === 'Meeting_Duration__c' || /customer facing time|meeting duration/i.test(f.label)],
  ['travel', (f) => f.name === 'Travel_Time__c' || /travel time/i.test(f.label)],
];

api.get('/team-ranking', wrap(async (req, res) => {
  const from = isoDate(req.query.from), to = isoDate(req.query.to);
  if (from > to) throw new HttpError(400, 'The start date is after the end date.');
  const all = req.query.all === '1';
  const me = sfId(req.session.sf.user.id);
  const team = all ? { source: 'all', members: [] } : await myTeam(req).catch(() => ({ source: null, members: [] }));
  const people = [{ id: me, name: req.session.sf.user.name || 'You', me: true }, ...team.members.filter((m) => m.id !== me)];
  const ids = people.map((p) => `'${sfId(p.id)}'`).join(', ');
  const whoIn = (field) => all ? `${field} != null` : `${field} IN (${ids})`;
  const ds = await dealSupportMeta(req), tm = await timeMeta(req);
  const who = tm.userFields[0], date = tm.dateFields[0];
  const hours = Object.fromEntries(TEAM_HOURS.map(([key, test]) => [key, ds.fields.find((f) => f.timeEntry && test(f)) || null]));
  const total = tm.hoursFields.find((f) => /total/i.test(f.label) && f.unit !== 'text') || null;
  const toHours = (f, v) => (Number(v) || 0) / (/minute|\bmins?\b/i.test(`${f.label} ${f.name}`) || f.unit === 'minutes' ? 60 : 1);
  const rows = new Map(people.map((p) => [p.id, { ...p, activities: 0, internal: 0, customer: 0, travel: 0, total: 0, won: 0, acv: 0, tcv: 0 }]));
  const row = (id) => {
    const found = rows.get(id) || [...rows.values()].find((r) => r.id.slice(0, 15) === String(id || '').slice(0, 15));
    if (found || !all || !id) return found;
    const added = { id, name: '', me: false, activities: 0, internal: 0, customer: 0, travel: 0, total: 0, won: 0, acv: 0, tcv: 0 };
    rows.set(id, added);
    return added;
  };

  // Deal Support hours, summed per person in Salesforce.
  const range = (f) => f.type === 'datetime' ? `${f.name} >= ${from}T00:00:00Z AND ${f.name} < ${addDaysIso(to, 1)}T00:00:00Z`
    : `${f.name} >= ${from} AND ${f.name} <= ${to}`;
  const sums = [...Object.entries(hours).filter(([, f]) => f).map(([k, f]) => `SUM(${f.name}) ${k}`), ...(total ? [`SUM(${total.name}) total`] : [])];
  const dsRecs = await query(req, `SELECT ${who.name} who, COUNT(Id) n${sums.length ? ', ' + sums.join(', ') : ''} FROM ${ds.object} ` +
    `WHERE ${whoIn(who.name)} AND ${range(date)} GROUP BY ${who.name}`);
  for (const r of dsRecs) {
    const p = row(r.who);
    if (!p) continue;
    p.activities = r.n || 0;
    for (const [k, f] of Object.entries(hours)) if (f) p[k] = toHours(f, r[k]);
    p.total = total ? toHours(total, r.total) : p.internal + p.customer + p.travel;
  }

  // Won opportunities where each person is the Lead SE, closed in the range.
  const lse = (await knownLeadSeFields(req)).Opportunity;
  let sales = null;
  if (lse?.isUser) {
    const run = (cols) => query(req, `SELECT ${lse.name} who, COUNT(Id) n${cols.map((c) => `, SUM(${c}) ${c === PIPELINE_VALUES[0] ? 'acv' : 'tcv'}`).join('')} ` +
      `FROM Opportunity WHERE IsWon = true AND ${NOT_SKIPPED} AND ${whoIn(lse.name)} AND CloseDate >= ${from} AND CloseDate <= ${to} GROUP BY ${lse.name}`);
    let recs;
    try { recs = await run(PIPELINE_VALUES); sales = { acv: true, tcv: true }; } catch (err) {
      if (err.status !== 400) throw err;
      recs = await run([]); sales = { acv: false, tcv: false };
    }
    for (const r of recs) {
      const p = row(r.who);
      if (!p) continue;
      p.won = r.n || 0;
      p.acv = Number(r.acv) || 0;
      p.tcv = Number(r.tcv) || 0;
    }
  }

  const unnamed = [...rows.values()].filter((p) => !p.name);
  for (const part of chunks(unnamed.map((p) => sfId(p.id)), IN_CHUNK)) {
    for (const u of await query(req, `SELECT Id, Name FROM User WHERE Id IN (${part.map((id) => `'${id}'`).join(', ')})`, 5000)) {
      const p = row(u.Id);
      if (p) p.name = u.Name;
    }
  }
  for (const p of unnamed) p.name ||= 'Unknown user';

  // Each person's SailPoint BOATs: those of the accounts they're Account Lead SE on, most accounts first.
  const af = await accountFilters(req).catch(() => null), acctLse = af?.se;
  const boatF = af?.boat && !['multipicklist', 'textarea'].includes(af.boat.type) ? af.boat : null;
  for (const p of rows.values()) p.boats = [];
  if (boatF && acctLse?.isUser) {
    try {
      for (const part of chunks([...rows.keys()].map(sfId), IN_CHUNK)) {
        const recs = await query(req, `SELECT ${acctLse.name} who, ${boatF.name} b, COUNT(Id) n FROM Account ` +
          `WHERE ${acctLse.name} IN (${part.map((id) => `'${id}'`).join(', ')}) AND ${boatF.name} != null GROUP BY ${acctLse.name}, ${boatF.name}`, 5000);
        for (const r of recs) row(r.who)?.boats.push({ boat: String(r.b), accounts: r.n || 0 });
      }
      for (const p of rows.values()) p.boats.sort((a, b) => b.accounts - a.accounts || a.boat.localeCompare(b.boat));
    } catch (err) {
      if (err.status !== 400) throw err;
    }
  }

  res.json({
    from, to, teamSource: team.source,
    fields: {
      person: who.label, date: date.label, leadSe: lse?.isUser ? 'Lead SE' : null, boat: boatF && acctLse?.isUser ? boatF.label : null,
      internal: hours.internal?.label || null, customer: hours.customer?.label || null, travel: hours.travel?.label || null,
      total: total?.label || 'Total (Internal + Customer Facing + Travel)',
    },
    sales,
    people: [...rows.values()],
  });
}));

// ---------- TES ----------

// TES Requests are the Deal Supports of this record type.
const TES_RECORD_TYPE = 'TES Request';
const TES_MAX = 5000;
// The Deal Support fields the TES tab uses: [key, label, API name when no field has that label].
// TES Requests are dated by Date of Activity, else Date Requested (TES Requests rarely have the first).
const TES_FIELDS = [
  ['activityDate', 'Date of Activity', 'Date_of_Sales_Activity__c'],
  ['requestDate', 'Date Requested', 'Date_Requested__c'],
  ['type', 'TES Type', 'TES_Offering__c'],
  ['stage', 'TES Stage', 'Stage__c'],
  ['leadSe', 'Opportunity Lead SE', 'Opportunity_Lead_SE__c'],
  ['assignedSe', 'Assigned SE', 'Regional_SE_IDN__c'],
  ['tesStatus', 'Most Recent TES Status', 'TES_Status__c'],
  ['status', 'Status', 'Status__c'],
  ['statusNotes', 'Most Recent TES Status Notes', 'Most_Recent_TES_Status_Notes__c'],
  ['lastStatus', 'Last TES Status', 'Last_TES_Status__c'],
  ['notes', 'Notes', 'RFP_Notes__c'],
  // When a Completed request finished: the first of these it has.
  ['completedDate', 'Date TES Completed', 'Date_TES_Complete_T80__c'],
  ['endDate', 'TES End Date', 'TES_End_Date__c'],
  ['stageDate', 'Last TES Stage', 'Last_TES_Stage__c'],
];
const lower = (s) => String(s ?? '').trim().toLowerCase();

// The TES Stage values a TES Request can be set to (its record type's, as the field is restricted), or
// null when the stage can't be changed here.
async function tesStageEdit(req, d, rt, stage) {
  const f = stage && d.fields.find((x) => x.name === stage.name);
  if (!f?.updateable || f.type !== 'picklist') return null;
  try {
    const pv = await sf(req, 'GET', `/services/data/${API}/ui-api/object-info/${d.name}/picklist-values/${sfId(rt.recordTypeId)}/${f.name}`);
    return { options: (pv.values || []).map((v) => v.value) };
  } catch (err) {
    if (err.status === 401 || err.status >= 502) throw err;
    return { options: (f.picklistValues || []).filter((v) => v.active).map((v) => v.value) };
  }
}

// The fields of a new TES Request, in this order: [label, API name when no field has that label].
const TES_CREATE_FIELDS = [
  ['TES Stage', 'Stage__c'],
  ['TES Type', 'TES_Offering__c'],
  ['Products to be Proofed', 'Products_to_be_Proofed__c'],
  ['Tech Specialist Role', 'Tech_Specialist_Role__c'],
  ['Preferred TES Start Date', 'Preferred_TES_Start_Date__c'],
  ['Notes', 'RFP_Notes__c'],
];

// The fields of a new RFP Request: its page layout's "Supplied by Submitter" fields, then the positioning
// and notes. The Deal Advancement team fills in the rest.
const RFP_CREATE_FIELDS = [
  ['Date Due to Customer', 'Date_Due_to_Customer__c'],
  ['Platform Request', 'Platform_Request__c'],
  ['Partner(s)', 'Partner_s__c'],
  ['Executive Summary Needed', 'Executive_Summary_Needed__c'],
  ['Signature Needed? (RFP)', 'Signature_Needed_RFP__c'],
  ['SailPoint Evaluator Guide Used?', 'Customer_Used_SailPoint_RFP_Template__c'],
  ['Customer received SSJ?', 'Customer_Received_SSJ__c'],
  ['RFP Document uploaded?', 'RFP_Document_uploaded__c'],
  ['Is this request from a Portal?', 'Is_this_request_from_a_Portal__c'],
  ['Describe Positioning for this Sale', 'Describe_Positioning_for_this_Sale__c'],
  ['Notes', 'RFP_Notes__c'],
];

// The form for a new TES or RFP Request (spec: [label, API name] pairs): those fields with the record type's
// picklist values and defaults, required as on its page layout. Null when the user can't create one.
async function requestCreateForm(req, d, rt, spec) {
  if (!d.createable || !rt.available) return null;
  const read = (path) => sf(req, 'GET', `/services/data/${API}${path}`).catch((err) => {
    if (err.status === 401 || err.status >= 502) throw err;
    return null;
  });
  const [pv, layout] = await Promise.all([
    read(`/ui-api/object-info/${d.name}/picklist-values/${sfId(rt.recordTypeId)}`),
    read(`/sobjects/${d.name}/describe/layouts/${sfId(rt.recordTypeId)}`),
  ]);
  const onLayout = new Map((layout?.editLayoutSections || []).flatMap((s) => s.layoutRows.flatMap((r) => r.layoutItems))
    .flatMap((i) => (i.layoutComponents || []).filter((c) => c.type === 'Field').map((c) => [c.value, !!i.required])));
  const fields = spec.map(([label, name]) => d.fields.find((x) => lower(x.label) === lower(label)) || d.fields.find((x) => x.name === name))
    .filter((f) => f?.createable)
    .map((f) => {
      const p = pv?.picklistFieldValues?.[f.name];
      const picklist = /picklist/.test(f.type)
        ? (p ? p.values.map((v) => v.value) : (f.picklistValues || []).filter((v) => v.active).map((v) => v.value)) : null;
      const def = p?.defaultValue?.value ?? f.defaultValue ?? null;
      return { name: f.name, label: f.label, type: f.type, length: f.length || null, picklist, help: f.inlineHelpText || null,
        required: onLayout.get(f.name) ?? (!f.nillable && !f.defaultedOnCreate && f.type !== 'boolean'),
        defaultValue: def != null && (!picklist || String(def).split(';').every((v) => picklist.includes(v))) ? def : null };
    });
  const account = d.fields.filter((f) => f.createable && f.type === 'reference' && f.referenceTo?.includes('Account'))
    .sort((a, b) => (b.name === 'Account_lookup__c') - (a.name === 'Account_lookup__c'))[0];
  return fields.length ? { fields, accountField: account?.name || null, setName: !!d.fields.find((f) => f.name === 'Name')?.createable } : null;
}

// A new TES or RFP Request on an opportunity, from its create form's fields: { fields: { apiName: value } }.
async function createRequest(req, res, kind, meta) {
  const oppId = sfId(req.params.id);
  const ds = await dealSupportMeta(req);
  const form = meta?.createForm;
  if (!form) throw new HttpError(403, `Your Salesforce user can't create ${kind}s.`);
  const byName = new Map(form.fields.map((f) => [f.name, f]));
  const body = { RecordTypeId: meta.recordTypeId, [ds.oppField]: oppId };
  for (const [k, v] of Object.entries(req.body?.fields || {})) {
    const f = byName.get(k);
    if (!f) throw new HttpError(400, `Field not settable here: ${k}`);
    if (f.type === 'boolean') { body[k] = v === true || v === 'true'; continue; }
    if (v === '' || v == null) continue;
    const value = String(v);
    if (f.picklist && !value.split(';').every((x) => f.picklist.includes(x))) throw new HttpError(400, `${f.label}: pick from the list.`);
    if (f.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new HttpError(400, `${f.label} must be a date.`);
    body[k] = f.length ? value.slice(0, f.length) : value;
  }
  const missing = form.fields.filter((f) => f.required && f.type !== 'boolean' && body[f.name] === undefined);
  if (missing.length) throw new HttpError(400, 'Required: ' + missing.map((f) => f.label).join(', '));
  const [opp] = await query(req, `SELECT AccountId FROM Opportunity WHERE Id = '${oppId}'`);
  if (!opp) throw new HttpError(404, 'Opportunity not found');
  // Salesforce names each Deal Support itself, but the name can't be empty; the account is the opportunity's.
  if (form.setName) body.Name = 'X';
  if (form.accountField && opp.AccountId) body[form.accountField] = opp.AccountId;
  const created = await sf(req, 'POST', `/services/data/${API}/sobjects/${ds.object}`, { body });
  const [rec] = await query(req, `SELECT Id, Name FROM ${ds.object} WHERE Id = '${sfId(created.id)}'`);
  res.json(rec || { Id: created.id });
}
api.post('/opportunities/:id/tes', wrap(async (req, res) => createRequest(req, res, TES_RECORD_TYPE, await tesMeta(req))));
api.post('/opportunities/:id/rfp', wrap(async (req, res) => createRequest(req, res, RFP_RECORD_TYPE, await rfpMeta(req))));

async function tesMeta(req) {
  if (req.session.tesMeta?.v === 10) return req.session.tesMeta;
  const ds = await dealSupportMeta(req);
  if (!ds.oppRel) throw new HttpError(400, `${ds.label} has no opportunity relationship to read the account through.`);
  const d = await sf(req, 'GET', `/services/data/${API}/sobjects/${ds.object}/describe`);
  const rt = (d.recordTypeInfos || []).find((r) => lower(r.name) === lower(TES_RECORD_TYPE));
  if (!rt) throw new HttpError(404, `${d.label} has no "${TES_RECORD_TYPE}" record type, or your user can't see it.`);
  const fields = {}, missing = [];
  for (const [key, label, name] of TES_FIELDS) {
    const f = d.fields.find((x) => lower(x.label) === lower(label)) || d.fields.find((x) => x.name === name);
    if (f) {
      fields[key] = { name: f.name, label: f.label, type: f.type, rel: f.type === 'reference' ? f.relationshipName || null : null,
        isUser: isUserRef(f), length: f.length || null };
    } else missing.push(label);
  }
  req.session.tesMeta = { v: 10, recordType: TES_RECORD_TYPE, object: ds.object, label: d.label,
    recordTypeId: rt.available ? rt.recordTypeId : null, canCreate: !!d.createable,
    fields, missing, updates: await tesUpdatesMeta(req, d), stageEdit: await tesStageEdit(req, d, rt, fields.stage),
    createForm: await requestCreateForm(req, d, rt, TES_CREATE_FIELDS) };
  return req.session.tesMeta;
}

// Change a TES Request's TES Stage.
api.patch('/tes/:id/stage', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const tm = await tesMeta(req);
  if (!tm.stageEdit) throw new HttpError(403, `Your user can't change the ${tm.fields.stage?.label || 'TES Stage'}.`);
  const stage = String(req.body?.stage || '');
  if (!tm.stageEdit.options.includes(stage)) throw new HttpError(400, `Pick a ${tm.fields.stage.label}: ${tm.stageEdit.options.join(', ')}.`);
  const [rec] = await query(req, `SELECT RecordType.Name FROM ${tm.object} WHERE Id = '${id}'`);
  if (!rec) throw new HttpError(404, `${tm.label} not found`);
  if (lower(rec.RecordType?.Name) !== lower(TES_RECORD_TYPE)) throw new HttpError(400, `That ${tm.label} isn't a ${TES_RECORD_TYPE}.`);
  await sf(req, 'PATCH', `/services/data/${API}/sobjects/${tm.object}/${id}`, { body: { [tm.fields.stage.name]: stage } });
  res.json({ ok: true });
}));

// TES Status updates: the "TES Status" records under a TES Request, each a status and notes; Salesforce
// keeps who entered it as its Created By. Null when the org (or the user) has no such object.
async function tesUpdatesMeta(req, dsDescribe) {
  for (const rel of dsDescribe.childRelationships || []) {
    if (!/tes_?status/i.test(rel.childSObject)) continue;
    const c = await sf(req, 'GET', `/services/data/${API}/sobjects/${rel.childSObject}/describe`).catch((err) => {
      if (err.status === 401 || err.status >= 502) throw err;
      return null;
    });
    if (!c || lower(c.label) !== 'tes status') continue;
    const status = c.fields.find((f) => f.type === 'picklist' && lower(f.label) === 'tes status');
    const notes = c.fields.find((f) => f.type === 'textarea' && lower(f.label) === 'notes');
    if (!status) continue;
    return {
      object: c.name, label: c.label, labelPlural: pluralLabel(c), parentField: rel.field,
      status: status.name, notes: notes?.name || null, notesLength: notes?.length || null,
      options: (status.picklistValues || []).filter((v) => v.active).map((v) => v.value),
      canCreate: !!c.createable && !!status.createable,
      canUpdate: !!c.updateable && !!status.updateable, canDelete: !!c.deletable,
    };
  }
  return null;
}

async function tesUpdatesOrFail(req) {
  const u = (await tesMeta(req)).updates;
  if (!u) throw new HttpError(404, 'No "TES Status" object under TES Requests was found, or your user can\'t see it.');
  return u;
}
const listTesUpdates = (req, u, id) => query(req, `SELECT Id, Name, ${u.status}${u.notes ? `, ${u.notes}` : ''}, CreatedBy.Name, CreatedDate ` +
  `FROM ${u.object} WHERE ${u.parentField} = '${id}' ORDER BY CreatedDate DESC`, 500);

// A status update's notes start with my initials ("KC:  ", unless they already do) and end with the TES Request's
// dates, assigned engineer, its local fields (kept here, not in Salesforce: see tesLocal) and the opportunity's close
// date. Fields the org doesn't have, or that are empty, say "not set". The opportunity's Primary Competitor isn't
// shown: it's only where Competitor starts.
async function tesNoteFields(req) {
  if (req.session.tesNoteFields?.v === 1) return req.session.tesNoteFields;
  const ds = await dealSupportMeta(req);
  const find = (d, label, name) => d.fields.find((x) => lower(x.label) === lower(label)) || d.fields.find((x) => x.name === name);
  const pick = (f) => f ? { name: f.name, rel: f.type === 'reference' ? f.relationshipName || null : null } : null;
  const [dsD, oppD] = await Promise.all([ds.object, 'Opportunity'].map((o) => sf(req, 'GET', `/services/data/${API}/sobjects/${o}/describe`)));
  req.session.tesNoteFields = { v: 1, start: pick(find(dsD, 'TES Start Date', 'TES_Start_Date__c')),
    competitor: pick(find(oppD, 'Primary Competitor', 'Primary_Competitor__c')) };
  return req.session.tesNoteFields;
}
const initialsOf = (name) => {
  const words = String(name || '').split(/\s+/).map((w) => w.replace(/[^\p{L}]/gu, '')).filter(Boolean);
  return words.length ? (words[0][0] + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase() : '';
};
async function tesNoteParts(req, id) {
  const ds = await dealSupportMeta(req), tm = await tesMeta(req), nf = await tesNoteFields(req);
  const f = tm.fields, o = ds.oppRel;
  const col = (x, via = '') => x ? (x.rel ? `${via}${x.rel}.Name` : `${via}${x.name}`) : null;
  const cols = [col(nf.start), col(f.endDate), col(f.assignedSe), `${o}.CloseDate`, col(nf.competitor, `${o}.`)].filter(Boolean);
  const [rec] = await query(req, `SELECT ${[...new Set(cols)].join(', ')} FROM ${ds.object} WHERE Id = '${id}'`);
  if (!rec) throw new HttpError(404, `${tm.label} not found`);
  const get = (path) => path?.split('.').reduce((v, k) => v?.[k], rec) ?? null;
  const date = (v) => /^\d{4}-\d{2}-\d{2}/.test(String(v || '')) ? `${+v.slice(5, 7)}/${+v.slice(8, 10)}/${v.slice(0, 4)}` : null;
  const val = (v) => v == null || v === '' ? 'not set' : String(v).replace(/;/g, ', ');
  const initials = initialsOf(req.session.sf.user.name);
  // before/after: the footer's lines around the local ones, which the form fills in as they're typed.
  return {
    initials,
    before: [
      `TES event Duration: ${date(get(col(nf.start))) || 'not set'} to ${date(get(col(f.endDate))) || 'not set'}`,
      `Assigned Engineer: ${val(get(col(f.assignedSe)))}`,
    ].join('\n'),
    after: `Opportunity Close Date: ${date(get(`${o}.CloseDate`)) || 'not set'}`,
    local: tesLocal.get(req, id, { competitor: String(get(col(nf.competitor, `${o}.`)) ?? '').replace(/;/g, ', ').slice(0, 120) }),
  };
}

// Competitor, Exec Readout Date, Use Cases Accepted and Customer Resource Agreement (yes until unticked) of a TES
// Request: kept in SF Desk's database (not Salesforce fields), set from the update form and written into every
// update's notes. Until they're first saved, Competitor starts as the opportunity's Primary Competitor (initial).
const tesLocal = {
  get: (req, id, initial = {}) => ({ competitor: '', execReadout: '', useCases: false, customerResources: true, ...initial,
    ...store.getSetting(orgOf(req), `tesLocal:${id}`) }),
  set(req, id, v) {
    const competitor = String(v?.competitor ?? '').trim().slice(0, 120);
    const execReadout = /^\d{4}-\d{2}-\d{2}$/.test(String(v?.execReadout || '')) ? v.execReadout : '';
    const useCases = v?.useCases === true;
    const customerResources = v?.customerResources !== false;
    store.saveSetting(orgOf(req), `tesLocal:${id}`, { competitor, execReadout, useCases, customerResources });
    return { competitor, execReadout, useCases, customerResources };
  },
};
const tesLocalLines = ({ competitor, execReadout, useCases, customerResources }) => [`Competitor: ${competitor || 'not set'}`,
  `Exec Readout Date: ${execReadout ? `${+execReadout.slice(5, 7)}/${+execReadout.slice(8, 10)}/${execReadout.slice(0, 4)}` : 'not set'}`,
  `Use Cases Accepted: ${useCases ? 'Yes' : 'No'}`,
  `Customer Resource Agreement: ${customerResources !== false ? 'Yes' : 'No'}`].join('\n');

// The notes as saved: initials, what was entered, then the footer, within the field's length. anyInitials (when
// editing someone's update) keeps whoever's initials it starts with.
const TES_FOOTER_START = '\n\nTES event Duration:';
function tesNoteText({ initials, before, after, local }, entered, max, { anyInitials = false } = {}) {
  const footer = `${before}\n${tesLocalLines(local)}\n${after}`;
  let notes = String(entered ?? '').trim();
  const has = anyInitials ? /^\p{L}{2,3}\s*:/u.test(notes) : initials && new RegExp(`^${initials}\\b`, 'i').test(notes);
  if (initials && !has) notes = `${initials}:  ${notes}`;
  return fitTesNotes(`${notes}\n\n${footer}`, max);
}
// Shortens what was entered, not the footer, to fit max characters.
function fitTesNotes(text, max) {
  if (!max || text.length <= max) return text;
  const at = text.lastIndexOf(TES_FOOTER_START);
  if (at < 0 || text.length - at >= max) return text.slice(0, max);
  return text.slice(0, max - (text.length - at)) + text.slice(at);
}

// What a new status update's notes get around what's entered, for the form to show.
api.get('/tes/:id/update-parts', wrap(async (req, res) => {
  res.json(await tesNoteParts(req, sfId(req.params.id)));
}));

// A TES Request's status updates, newest first.
api.get('/tes/:id/updates', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const u = await tesUpdatesOrFail(req);
  res.json({ records: await listTesUpdates(req, u, id) });
}));

// The TES Request's Most Recent TES Status, its notes and Last TES Status date follow its newest update (records,
// newest first); when no automation in the org has set them, they're set here. Returns a warning, or null.
async function syncTesLatest(req, id, u, records) {
  const newest = records[0];
  if (!newest) return null;
  const ds = await dealSupportMeta(req), f = (await tesMeta(req)).fields;
  const notes = u.notes ? newest[u.notes] || null : null;
  const day = new Date(String(newest.CreatedDate).replace(/\+0000$/, 'Z')).toLocaleDateString('en-CA');
  const latest = [[f.tesStatus, newest[u.status]], [f.statusNotes, notes && fitTesNotes(notes, f.statusNotes?.length)], [f.lastStatus, day]]
    .filter(([x]) => x?.name);
  if (!latest.length) return null;
  const [rec] = await query(req, `SELECT ${latest.map(([x]) => x.name).join(', ')} FROM ${ds.object} WHERE Id = '${id}'`);
  const same = (a, b) => String(a ?? '').replace(/\r\n/g, '\n').trim() === String(b ?? '').replace(/\r\n/g, '\n').trim();
  if (!latest.some(([x, v]) => x !== f.lastStatus && !same(rec?.[x.name], v))) return null;
  try {
    await sf(req, 'PATCH', `/services/data/${API}/sobjects/${ds.object}/${id}`, { body: Object.fromEntries(latest.map(([x, v]) => [x.name, v])) });
    return null;
  } catch (err) {
    if (err.status === 401 || err.status >= 502) throw err;
    return `The update was saved, but the ${ds.label}'s ${f.tesStatus?.label || 'status'} couldn't be set: ${err.message}`;
  }
}
const tesStatusOf = (u, body) => {
  const status = String(body?.status || '');
  if (!u.options.includes(status)) throw new HttpError(400, `Pick a TES Status: ${u.options.join(', ')}.`);
  return status;
};
// One of this TES Request's updates, or 404.
async function tesUpdateOf(req, u, id, uid) {
  const [rec] = await query(req, `SELECT Id, ${u.parentField} FROM ${u.object} WHERE Id = '${uid}'`);
  if (!rec || sfId(rec[u.parentField]) !== id) throw new HttpError(404, `That ${u.label} update isn't on this request.`);
  return rec;
}

// Add a status update. local ({ competitor, execReadout, useCases, customerResources }) saves the request's local fields first (see tesLocal);
// the notes always end with them (see tesNoteText).
api.post('/tes/:id/updates', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const u = await tesUpdatesOrFail(req);
  if (!u.canCreate) throw new HttpError(403, `Your user can't create ${u.labelPlural}.`);
  const status = tesStatusOf(u, req.body);
  const parts = await tesNoteParts(req, id);
  if (req.body?.local) parts.local = tesLocal.set(req, id, req.body.local);
  const notes = tesNoteText(parts, req.body?.notes, u.notesLength);
  await sf(req, 'POST', `/services/data/${API}/sobjects/${u.object}`,
    { body: { [u.parentField]: id, [u.status]: status, ...(u.notes ? { [u.notes]: notes || null } : {}) } });
  const records = await listTesUpdates(req, u, id);
  res.json({ records, warning: await syncTesLatest(req, id, u, records) });
}));

// Edit an update: its status and what was entered (notes without the footer); the footer is written again with the
// request's details and local fields as they are now (local saves those first, as when adding).
api.patch('/tes/:id/updates/:uid', wrap(async (req, res) => {
  const id = sfId(req.params.id), uid = sfId(req.params.uid);
  const u = await tesUpdatesOrFail(req);
  if (!u.canUpdate) throw new HttpError(403, `Your user can't change ${u.labelPlural}.`);
  const status = tesStatusOf(u, req.body);
  await tesUpdateOf(req, u, id, uid);
  const parts = await tesNoteParts(req, id);
  if (req.body?.local) parts.local = tesLocal.set(req, id, req.body.local);
  const notes = tesNoteText(parts, req.body?.notes, u.notesLength, { anyInitials: true });
  await sf(req, 'PATCH', `/services/data/${API}/sobjects/${u.object}/${uid}`,
    { body: { [u.status]: status, ...(u.notes ? { [u.notes]: notes || null } : {}) } });
  const records = await listTesUpdates(req, u, id);
  res.json({ records, warning: await syncTesLatest(req, id, u, records) });
}));

// Delete an update (it goes to Salesforce's Recycle Bin); the request then follows the newest one left.
api.delete('/tes/:id/updates/:uid', wrap(async (req, res) => {
  const id = sfId(req.params.id), uid = sfId(req.params.uid);
  const u = await tesUpdatesOrFail(req);
  if (!u.canDelete) throw new HttpError(403, `Your user can't delete ${u.labelPlural}.`);
  await tesUpdateOf(req, u, id, uid);
  await sf(req, 'DELETE', `/services/data/${API}/sobjects/${u.object}/${uid}`);
  const records = await listTesUpdates(req, u, id);
  res.json({ records, warning: await syncTesLatest(req, id, u, records) });
}));

// The TES Requests matching `where` (SOQL conditions), newest first, with the fields the TES tab shows.
async function queryTes(req, ds, tm, where) {
  const f = tm.fields, o = ds.oppRel;
  const fields = [...dsReadFields(ds), 'Name', ds.oppField, `${o}.Name`, `${o}.AccountId`, `${o}.Account.Name`,
    `${o}.Account.OwnerId`, `${o}.Account.Owner.Name`, ...Object.values(f).flatMap((x) => [x.name, ...(x.rel ? [`${x.rel}.Name`] : [])])]
    .filter((x, i, all) => all.indexOf(x) === i);
  const order = [...[f.activityDate, f.requestDate].filter(Boolean).map((x) => `${x.name} DESC NULLS LAST`), 'CreatedDate DESC'].join(', ');
  const run = (cols) => query(req, `SELECT ${cols.join(', ')} FROM ${ds.object} ` +
    `WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${TES_MAX}`, TES_MAX);
  try {
    return await run(fields);
  } catch (err) {
    // Not every custom object has an owner; retry without it.
    if (err.status !== 400) throw err;
    return run(fields.filter((x) => x !== 'Owner.Name'));
  }
}

// The RFP Request columns for an opportunity's page: Status, RFP Type, Date Due to Customer, Proposal
// Manager and Assigned SE, each when the org has it. Null without an RFP Request record type.
const RFP_RECORD_TYPE = 'RFP Request';
const RFP_FIELDS = [['status', 'Status__c', /^status$/i], ['type', 'RFP_Type__c', /^rfp type$/i],
  ['due', 'Date_Due_to_Customer__c', /^date due to customer$/i], ['manager', 'Assigned_To__c', /^proposal manager$/i],
  ['assignedSe', 'Regional_SE_IDN__c', /^assigned se$/i]];
async function rfpMeta(req) {
  if (req.session.rfpMeta?.v === 2) return req.session.rfpMeta.meta;
  const ds = await dealSupportMeta(req);
  const d = await sf(req, 'GET', `/services/data/${API}/sobjects/${ds.object}/describe`);
  const rt = (d.recordTypeInfos || []).find((r) => lower(r.name) === lower(RFP_RECORD_TYPE));
  const fields = {};
  for (const [key, name, label] of RFP_FIELDS) {
    const f = d.fields.find((x) => x.name === name) || d.fields.find((x) => label.test(x.label));
    if (f) fields[key] = { name: f.name, label: f.label, type: f.type, rel: f.type === 'reference' ? f.relationshipName || null : null };
  }
  const meta = rt ? { recordType: rt.name, label: d.label, fields, recordTypeId: rt.available ? rt.recordTypeId : null,
    createForm: rt.available ? await requestCreateForm(req, d, rt, RFP_CREATE_FIELDS) : null } : null;
  req.session.rfpMeta = { v: 2, meta };
  return meta;
}

// My time on TES and RFP Requests: the hours of my Deal Supports (Assigned SE = me) whose Related TES Link
// or RFP Request names the request, as { myTime: { labels }, byRequest: { requestId: [hours] } }. Null
// when the org has neither link or no hours field.
async function myRequestHours(req) {
  const [rr, tm, ds] = await Promise.all([relatedRequestMeta(req), timeMeta(req), dealSupportMeta(req)]);
  const by = tm.userFields[0], hours = tm.hoursFields[0];
  if (!rr.kinds.length || !by || !hours) return null;
  const links = rr.kinds.map((k) => k.field);
  const records = await query(req, `SELECT ${[...new Set([...links, hours.name])].join(', ')} FROM ${rr.object} ` +
    `WHERE ${by.name} = '${sfId(req.session.sf.user.id)}' AND (${links.map((f) => `${f} != null`).join(' OR ')})`, 10000);
  const byRequest = {};
  for (const r of records) for (const f of links) if (r[f]) (byRequest[r[f]] ||= []).push(r[hours.name] ?? null);
  return { myTime: { labelPlural: ds.labelPlural, mineLabel: by.label, hoursLabel: hours.label, hoursUnit: hours.unit }, byRequest };
}
// Everyone's Deal Supports linked to one TES or RFP Request (by Related TES Link or RFP Request), newest first,
// with the date, who they're assigned to, the activity and the hours; `mine` marks mine.
api.get('/requests/:id/deal-supports', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const [rr, tm, ds] = await Promise.all([relatedRequestMeta(req), timeMeta(req), dealSupportMeta(req)]);
  if (!rr.kinds.length) throw new HttpError(404, `${ds.label} has no Related TES Link or RFP Request field.`);
  const by = tm.userFields[0], hours = tm.hoursFields[0], date = tm.dateFields[0], activity = activityField(ds);
  const cols = ['Id', 'Name', ds.oppField, ...(ds.oppRel ? [`${ds.oppRel}.Name`] : []), date.name,
    ...(hours ? [hours.name] : []), ...(by ? [by.name, ...(by.rel ? [`${by.rel}.Name`] : [])] : []), ...(activity ? [activity.name] : [])];
  const records = await query(req, `SELECT ${[...new Set(cols)].join(', ')} FROM ${ds.object} ` +
    `WHERE ${rr.kinds.map((k) => `${k.field} = '${id}'`).join(' OR ')} ORDER BY ${date.name} DESC NULLS LAST LIMIT 500`, 500);
  const me = String(req.session.sf.user.id).slice(0, 15);
  res.json({
    label: ds.label, labelPlural: ds.labelPlural, dateLabel: date.label, activityLabel: activity?.label || null,
    hoursLabel: hours?.label || null, hoursUnit: hours?.unit || null, byLabel: by?.label || null,
    records: records.map((r) => ({ Id: r.Id, Name: r.Name, oppId: r[ds.oppField] || null, oppName: ds.oppRel ? r[ds.oppRel]?.Name || null : null,
      date: String(r[date.name] || '').slice(0, 10), hours: hours ? r[hours.name] ?? null : null,
      who: by?.rel ? r[by.rel]?.Name || '' : '', mine: !!by && String(r[by.name] || '').slice(0, 15) === me,
      activity: activity ? String(r[activity.name] ?? '').split(';').join(', ') : '' })),
  });
}));

// Each record with its myHours; my time is extra, so the list still loads when it can't be read.
async function withMyHours(req, lists) {
  const mh = await myRequestHours(req).catch((err) => { if (err.status === 401) throw err; return null; });
  return { myTime: mh?.myTime || null, lists: lists.map((list) => list.map((r) => ({ ...r, myHours: mh?.byRequest[r.Id] || [] }))) };
}

// The TES Requests and RFP Requests on one opportunity, for its page; `open` marks the unfinished ones.
api.get('/opportunities/:id/tes', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const ds = await dealSupportMeta(req), tm = await tesMeta(req);
  let records = (await queryTes(req, ds, tm, [`RecordType.Name = ${soqlStr(TES_RECORD_TYPE)}`, `${ds.oppField} = '${id}'`]))
    .map((r) => ({ ...r, open: tesOpen(tm.fields.stage && r[tm.fields.stage.name]) }));
  let rfp = null;
  try {
    const rm = await rfpMeta(req);
    if (rm) {
      const f = rm.fields;
      const cols = ['Id', 'Name', 'CreatedDate', ...Object.values(f).flatMap((x) => [x.name, ...(x.rel ? [`${x.rel}.Name`] : [])])];
      const recs = await query(req, `SELECT ${[...new Set(cols)].join(', ')} FROM ${ds.object} ` +
        `WHERE RecordType.Name = ${soqlStr(rm.recordType)} AND ${ds.oppField} = '${id}' ORDER BY CreatedDate DESC LIMIT 200`, 200);
      rfp = { ...rm, records: recs.map((r) => ({ ...r, open: rfpOpen(f.status && r[f.status.name], r.CreatedDate) })) };
    }
  } catch (err) {
    if (err.status === 401) throw err;
    rfp = { error: err.message, records: [] };
  }
  const { myTime, lists: [tesMine, rfpMine] } = await withMyHours(req, [records, rfp?.records || []]);
  records = tesMine;
  if (rfp) rfp.records = rfpMine;
  res.json({ ...tm, oppField: ds.oppField, oppRel: ds.oppRel, records, rfp, myTime });
}));

// Every TES Request on an open opportunity, newest first. team = mine (the default; I'm its Opportunity Lead SE or Assigned
// SE), team (me or anyone on my team is), a team member's User Id (they are), or all. There is no
// BOAT filter here; the page applies the sales rep filter.
api.get('/tes', wrap(async (req, res) => {
  const ds = await dealSupportMeta(req);
  const team = String(req.query.team || 'mine').slice(0, 20);
  const kind = `tes-open:${team}`;
  res.json(await withCacheFallback(req, res, async () => {
    const tm = await tesMeta(req), f = tm.fields, o = ds.oppRel;
    const where = [`RecordType.Name = ${soqlStr(TES_RECORD_TYPE)}`, `${o}.IsClosed = false`];
    if (team !== 'all') {
      const se = [f.leadSe, f.assignedSe].filter((x) => x?.isUser);
      if (!se.length) throw new HttpError(400, `No Opportunity Lead SE or Assigned SE user field found on ${ds.label}.`);
      const self = req.session.sf.user.id;
      let people = [self];
      if (team !== 'mine') {
        const { members } = await myTeam(req).catch(() => ({ members: [] }));
        people = team === 'team' ? [self, ...members.map((m) => m.id)] : members.filter((m) => m.id === team).map((m) => m.id);
        if (!people.length) throw new HttpError(400, "That person isn't on your team any more. Pick another.");
      }
      const ids = people.map((id) => `'${sfId(id)}'`).join(', ');
      where.push(`(${se.map((x) => `${x.name} IN (${ids})`).join(' OR ')})`);
    }
    const found = await queryTes(req, ds, tm, where);
    const { myTime, lists: [records] } = await withMyHours(req, [found]);
    const out = { ...tm, oppField: ds.oppField, oppRel: o, team, truncated: found.length >= TES_MAX, records, myTime };
    store.saveSetting(orgOf(req), kind, out);
    return out;
  }, () => {
    const saved = store.getSetting(orgOf(req), kind);
    return saved && { data: saved };
  }));
}));

// ---------- My Calendar ----------

// Your Salesforce calendar (Event records you own; invitees get their own copy) for a date range,
// each marked as covered by a Deal Support or not. An event is covered when a Deal Support was
// created from it here (remembered in the local database), or when one of yours has the same
// activity date and the event's opportunity, the event's account, or the event's subject as its name.
// Outreach can log one meeting twice at the same time (once on the account, once on the opportunity,
// that copy's subject prefixed "[Backstory | ...]"); those are shown as one event.

const EVENT_READ = ['Id', 'Subject', 'AccountId', 'StartDateTime', 'EndDateTime', 'IsAllDayEvent', 'ActivityDate', 'DurationInMinutes',
  'Location', 'Description', 'WhatId', 'What.Name', 'What.Type', 'WhoId', 'Who.Name', 'Who.Type', 'ShowAs'];

// Which Deal Support fields a new one from an event fills in: name, date, duration, details and
// the person (Assigned SE). Picked from the fields on the create form; the person may be set by
// the server even when the layout leaves it off the form.
async function calendarMeta(req) {
  if (req.session.calendarMeta) return req.session.calendarMeta;
  const ds = await dealSupportMeta(req);
  const tm = await timeMeta(req).catch(() => null);
  const d = await sf(req, 'GET', `/services/data/${API}/sobjects/${ds.object}/describe`);
  const desc = new Map(d.fields.map((f) => [f.name, f]));
  const form = ds.fields.filter((f) => f.createable);
  const text = (f) => `${f.label} ${f.name}`;
  const best = (list, score) => list.map((f) => ({ f, s: score(f) })).filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)[0]?.f || null;

  const nameField = form.find((f) => f.name === 'Name') || null;
  const dateField = best(form.filter((f) => f.type === 'date' || f.type === 'datetime'), (f) =>
    f.name === 'Date_of_Sales_Activity__c' ? 10
      : tm?.dateFields[0]?.name === f.name ? 9
      : /activity|meeting|event/i.test(text(f)) && /date/i.test(text(f)) ? 8
      : /date/i.test(text(f)) && f.type === 'date' ? 3 : 0);
  const hoursField = best(form.filter((f) => ['double', 'int', 'picklist', 'string'].includes(f.type)), (f) =>
    /customer facing/i.test(f.label) && ['double', 'int'].includes(f.type) ? 11
      : f.name === 'Meeting_Duration__c' ? 10
      : /meeting|customer facing/i.test(text(f)) && /duration|time|hour|hrs/i.test(text(f)) ? 8
      : /duration/i.test(text(f)) ? 6 : 0);
  // Internal time: a meeting with only my colleagues goes here, with 0 customer-facing time.
  const internalField = form.find((f) => f.name !== hoursField?.name && ['double', 'int'].includes(f.type) && /internal time/i.test(f.label)) ||
    form.find((f) => f.name !== hoursField?.name && f.name === 'Prep_Time__c' && ['double', 'int'].includes(f.type)) || null;
  const textareas = form.filter((f) => f.type === 'textarea');
  const descField = best(textareas, (f) =>
    (/description of (the )?request|request description/i.test(f.label) ? 20
      : /description|details?|notes?|summary|agenda|comments?|activity/i.test(text(f)) ? 10 : 1) + Math.min(f.length || 0, 131072) / 131072);

  // The person: the "mine" field from My Time (Assigned SE), if it is a creatable user lookup.
  const userName = tm?.userFields?.find((f) => f.name !== 'OwnerId' && f.name !== 'CreatedById')?.name;
  const userDesc = userName && desc.get(userName);
  const userField = userDesc?.createable && userDesc.referenceTo?.includes('User') ? userName : null;

  // A direct Account lookup on Deal Support, if there is one (else the account comes via the opportunity).
  const acctField = d.fields.filter((f) => f.type === 'reference' && f.referenceTo?.includes('Account'))
    .sort((a, b) => (b.name === 'Account_lookup__c') - (a.name === 'Account_lookup__c'))[0];

  const meta = {
    nameField: nameField && { name: nameField.name, length: nameField.length },
    dateField: dateField && { name: dateField.name, type: dateField.type },
    hoursField: hoursField && { name: hoursField.name, type: hoursField.type, picklist: hoursField.picklist,
      unit: ['double', 'int'].includes(hoursField.type) ? timeUnit(desc.get(hoursField.name) || hoursField) : 'text' },
    internalField: internalField && { name: internalField.name, unit: timeUnit(desc.get(internalField.name) || internalField) },
    descField: descField && { name: descField.name, length: descField.length },
    userField: userField && { name: userField, label: userDesc.label.replace(/\s+ID$/, ''), onForm: form.some((f) => f.name === userField) },
    // Date and person fields used to find my existing Deal Supports for an event.
    matchDate: (dateField || tm?.dateFields[0])?.name || null,
    matchUser: userField || tm?.userFields?.[0]?.name || null,
    matchAccount: acctField?.name || null,
    matchAccountRel: acctField?.relationshipName || null,
  };
  req.session.calendarMeta = meta;
  return meta;
}

const isoDateTime = (v) => {
  const s = String(v || '');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(s) || isNaN(Date.parse(s))) {
    throw new HttpError(400, 'Invalid date-time (expected ISO format in UTC)');
  }
  return s.replace(/\.\d+Z$/, 'Z');
};
const isoDate = (v) => {
  const s = String(v || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new HttpError(400, 'Invalid date (expected YYYY-MM-DD)');
  return s;
};

// My Deal Supports dated within [d0, d1], for matching events to them, with their accounts' Ids,
// names and websites (Microsoft 365 events only have a title and attendees to go on).
async function myDealSupportsBetween(req, ds, cm, d0, d1) {
  if (!cm.matchDate) return [];
  const me = sfId(req.session.sf.user.id);
  const tm = await timeMeta(req).catch(() => null);
  const opp = tm?.oppRel;
  const acct = cm.matchAccount && cm.matchAccountRel;
  const hours = tm?.hoursFields[0], activity = activityField(ds);
  const fields = ['Id', 'Name', cm.matchDate, ds.oppField, ...(hours ? [hours.name] : []), ...(activity ? [activity.name] : []),
    ...(opp ? [`${opp}.Name`, `${opp}.AccountId`, `${opp}.Account.Name`, `${opp}.Account.Website`] : []),
    ...(cm.matchAccount ? [cm.matchAccount] : []), ...(acct ? [`${acct}.Name`, `${acct}.Website`] : [])];
  const dateType = cm.dateField?.name === cm.matchDate ? cm.dateField.type : 'date';
  const range = dateType === 'datetime'
    ? `${cm.matchDate} >= ${d0}T00:00:00Z AND ${cm.matchDate} <= ${d1}T23:59:59Z`
    : `${cm.matchDate} >= ${d0} AND ${cm.matchDate} <= ${d1}`;
  const who = [cm.matchUser && `${cm.matchUser} = '${me}'`, `CreatedById = '${me}'`].filter(Boolean);
  const run = (f) => query(req, `SELECT ${[...new Set(f)].join(', ')} FROM ${ds.object} ` +
    `WHERE ${range} AND (${[...new Set(who)].join(' OR ')})`, 2000);
  // Website can be hidden by field security; carry on without it.
  const recs = await run(fields).catch((err) => {
    if (err.status !== 400) throw err;
    return run(fields.filter((f) => !f.endsWith('.Website')));
  });
  return recs.map((r) => {
    const accts = [acct && r[acct], opp && r[opp]?.Account].filter(Boolean);
    return { Id: r.Id, Name: r.Name, date: String(r[cm.matchDate] || '').slice(0, 10),
      oppId: r[ds.oppField] || null, oppName: opp ? r[opp]?.Name || null : null,
      accountIds: [cm.matchAccount && r[cm.matchAccount], opp && r[opp]?.AccountId].filter(Boolean),
      accountNames: accts.map((a) => a.Name).filter(Boolean),
      hours: hours ? r[hours.name] ?? null : null, activity: activity ? String(r[activity.name] ?? '').split(';').join(', ') : '',
      domains: accts.map((a) => domainOf(a.Website)).filter(Boolean) };
  });
}

// Deal Supports by Id (to check the linked ones still exist), with their opportunity.
async function dealSupportsById(req, ds, ids) {
  if (!ids.length) return [];
  const opp = (await timeMeta(req).catch(() => null))?.oppRel;
  const recs = await query(req, `SELECT Id, Name, ${ds.oppField}${opp ? `, ${opp}.Name` : ''} FROM ${ds.object} ` +
    `WHERE Id IN (${ids.map((id) => `'${sfId(id)}'`).join(', ')})`, 500);
  return recs.map((r) => ({ Id: r.Id, Name: r.Name, oppId: r[ds.oppField] || null, oppName: opp ? r[opp]?.Name || null : null }));
}

// The subject without an Outreach "[Backstory | ...]" prefix, for spotting duplicates and naming Deal Supports.
const cleanSubject = (s) => String(s || '').replace(/^\s*\[backstory\b[^\]]*\]\s*/i, '').trim();

// "https://www.kochind.com/about" -> "kochind.com"
function domainOf(url) {
  const host = String(url || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').split(/[/?#:]/)[0].replace(/^www\./, '');
  return /\.[a-z]{2,}$/.test(host) ? host : null;
}
// The registrable part of a domain, roughly: "mail.kochind.com" -> "kochind", "bnb.co.uk" -> "bnb".
const domainLabel = (d) => d.split('.').filter((x, i, all) => i < all.length - 1 && !(all.length > 2 && i === all.length - 2 && x.length <= 3)).pop() || d;

// Words too common in account names or meeting titles to tie a meeting to an account.
const NAME_STOP = new Set(['the', 'and', 'inc', 'corp', 'corporation', 'company', 'llc', 'ltd', 'plc', 'group', 'holdings',
  'international', 'industries', 'global', 'services', 'solutions', 'technologies', 'technology', 'systems', 'bank',
  'university', 'health', 'healthcare', 'financial', 'insurance', 'national', 'american', 'united', 'sailpoint',
  'meeting', 'call', 'sync', 'touchpoint', 'demo', 'review', 'monthly', 'weekly', 'strategy', 'identity', 'security']);
const nameWords = (s) => String(s || '').toLowerCase().split(/[^a-z0-9&]+/).filter(Boolean);

// Does a meeting title name this account? The whole name (less "Inc", "Corp"...) as words, or any
// distinctive word of it ("Koch" in "Koch Industries", "B&B" in "B&B Hotels").
function titleNamesAccount(title, account) {
  const t = ` ${nameWords(title).join(' ')} `;
  const words = nameWords(account);
  const core = words.filter((w) => !['inc', 'corp', 'corporation', 'company', 'llc', 'ltd', 'plc', 'the'].includes(w)).join(' ');
  if (core.length >= 2 && t.includes(` ${core} `)) return true;
  // Otherwise only the name's leading word: "Koch" names Koch Capabilities, LLC, but "Capabilities" doesn't.
  const lead = words.find((w) => !NAME_STOP.has(w));
  return !!lead && (lead.length >= 4 || lead.includes('&')) && t.includes(` ${lead} `);
}

// Email domains that say nothing about the customer: my company's and free mail.
const NOT_CUSTOMER = new Set(['sailpoint.com', 'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
  'yahoo.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'resource.calendar.google.com']);

// Who a meeting is with, from its attendees' emails (mine left out): "external" when anyone is outside
// sailpoint.com (and my own login's domain), "internal" when everyone is inside, null when nobody is known.
// Room and resource calendars don't count.
const INTERNAL_DOMAINS = ['sailpoint.com'];
function audienceOf(emails, myDomain) {
  const inside = (d) => d === myDomain || INTERNAL_DOMAINS.some((x) => d === x || d.endsWith('.' + x));
  const room = (d) => d === 'resource.calendar.google.com' || d.endsWith('.onmicrosoft.com');
  const domains = emails.map((m) => String(m || '').toLowerCase().trim().split('@')[1]).filter((d) => d && !room(d));
  if (!domains.length) return null;
  return domains.every(inside) ? 'internal' : 'external';
}

// The customer domains among a meeting's attendee emails: not mine, not free mail, not room calendars.
function customerDomains(emails, myDomain) {
  const own = (d) => d === myDomain || NOT_CUSTOMER.has(d) || [...NOT_CUSTOMER].some((x) => d.endsWith('.' + x)) ||
    d.endsWith('.onmicrosoft.com');
  return [...new Set(emails.map((m) => String(m || '').toLowerCase().trim().split('@')[1]).filter((d) => d && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d) && !own(d)))];
}

// Accounts an email domain belongs to: those whose Website is the domain (or its parent, for
// "us.acme.com"), else those with the most Contacts at that domain. Cached for an hour.
const domainAccountCache = new Map(); // `${org}|${domain}` -> { at, accounts }
async function accountsForDomains(req, domains) {
  const org = orgOf(req), out = new Map(), todo = [];
  for (const d of domains.slice(0, 10)) {
    const hit = domainAccountCache.get(`${org}|${d}`);
    if (hit && Date.now() - hit.at < 3600_000) out.set(d, hit.accounts); else todo.push(d);
  }
  if (todo.length) {
    const sites = await query(req, `SELECT Id, Name, Website FROM Account WHERE ` +
      todo.map((d) => `Website LIKE '%${soqlLike(domainLabel(d) + '.')}%'`).join(' OR '), 500).catch(() => []);
    const contacts = await query(req, `SELECT AccountId, Account.Name, Email FROM Contact WHERE AccountId != null AND (` +
      todo.map((d) => `Email LIKE '%@${soqlLike(d)}'`).join(' OR ') + ')', 2000).catch(() => []);
    for (const d of todo) {
      let accounts = sites.filter((a) => { const w = domainOf(a.Website); return w && (d === w || d.endsWith('.' + w)); })
        .map((a) => ({ Id: a.Id, Name: a.Name, how: 'website' }));
      if (!accounts.length) {
        const n = new Map();
        for (const c of contacts) {
          if (String(c.Email || '').toLowerCase().split('@')[1] !== d) continue;
          const a = n.get(c.AccountId) || { Id: c.AccountId, Name: c.Account?.Name || '', how: 'contacts', contacts: 0 };
          a.contacts++;
          n.set(c.AccountId, a);
        }
        const top = Math.max(0, ...[...n.values()].map((a) => a.contacts));
        accounts = [...n.values()].filter((a) => a.contacts * 2 > top).sort((a, b) => b.contacts - a.contacts);
      }
      domainAccountCache.set(`${org}|${d}`, { at: Date.now(), accounts });
      out.set(d, accounts);
    }
  }
  return out;
}

// The local calendar date a Salesforce event falls on, given the page's UTC offset in minutes (from getTimezoneOffset).
// (iso) => its YYYY-MM-DD in the IANA time zone tz, or null for a zone this JavaScript doesn't know.
function zonedDay(tz) {
  if (!/^[A-Za-z_]+(\/[A-Za-z0-9_+\-]+){0,2}$/.test(String(tz || ''))) return null;
  let f;
  try { f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }); } catch { return null; }
  return (iso) => {
    const p = Object.fromEntries(f.formatToParts(new Date(String(iso).replace(/\+0000$/, 'Z'))).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}`;
  };
}

function eventDate(e, tzOffset) {
  if (e.IsAllDayEvent) return e.ActivityDate;
  const t = Date.parse(String(e.StartDateTime).replace(/\+0000$/, 'Z')) - tzOffset * 60_000;
  return new Date(t).toISOString().slice(0, 10);
}

// Salesforce Events I own, as calendar events. Copies of one meeting (same start, same subject once
// the Backstory prefix is gone) are collapsed, keeping the opportunity copy.
async function salesforceEvents(req, { from, to, d0, d1, tz }) {
  const me = sfId(req.session.sf.user.id);
  const where = `OwnerId = '${me}' AND IsRecurrence = false AND (` +
    `(IsAllDayEvent = false AND StartDateTime < ${to} AND EndDateTime > ${from}) OR ` +
    `(IsAllDayEvent = true AND ActivityDate >= ${d0} AND ActivityDate <= ${d1}))`;
  const events = await query(req, `SELECT ${EVENT_READ.join(', ')} FROM Event WHERE ${where} ORDER BY StartDateTime ASC`, 1000);
  const norm = (s) => cleanSubject(s).toLowerCase();
  const groups = new Map();
  for (const e of events) {
    const key = `${e.IsAllDayEvent ? e.ActivityDate : e.StartDateTime}|${norm(e.Subject)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const isOpp = (e) => whatType(e) === 'Opportunity';
  const list = [...groups.values()].map((copies) => {
    const e = copies.find(isOpp) || copies[0];
    return {
      id: e.Id, copies: copies.filter((c) => c !== e).map((c) => c.Id), sfEvent: true,
      subject: e.Subject || '(no subject)', title: cleanSubject(e.Subject) || '(no subject)', start: e.StartDateTime, end: e.EndDateTime,
      allDay: !!e.IsAllDayEvent, date: eventDate(e, tz), minutes: e.DurationInMinutes ?? null, location: e.Location || '',
      lastDate: e.IsAllDayEvent && e.DurationInMinutes > 1440 ? addDaysIso(e.ActivityDate, Math.round(e.DurationInMinutes / 1440) - 1) : null,
      description: e.Description || '', who: e.Who?.Name || '', showAs: e.ShowAs || '',
      what: e.WhatId ? { id: e.WhatId, name: e.What?.Name || '', type: whatType(e) } : null,
      oppId: isOpp(e) ? e.WhatId : null,
      accountIds: [...new Set(copies.flatMap((c) => [c.AccountId, whatType(c) === 'Account' && c.WhatId]).filter(Boolean))],
      domains: [], audience: null,
      // A contact or lead on the meeting means a customer is in it.
      withContact: copies.some((c) => c.WhoId && ['Contact', 'Lead'].includes(c.Who?.Type || ({ '003': 'Contact', '00Q': 'Lead' })[String(c.WhoId).slice(0, 3)])),
    };
  });
  // Invitees' emails say who the meeting is with (customer-facing or internal time) and, for events
  // linked to nothing, their domains help find the account.
  if (list.length) {
    const myDomain = String(req.session.sf.user.username || '').split('@')[1]?.toLowerCase();
    const ids = list.flatMap((e) => [e.id, ...e.copies]).map((id) => `'${sfId(id)}'`);
    const rels = [];
    for (let i = 0; i < ids.length; i += 200) {
      rels.push(...await query(req, `SELECT EventId, Relation.Email FROM EventRelation WHERE EventId IN (${ids.slice(i, i + 200).join(', ')})`, 2000)
        .catch(() => []));
    }
    for (const e of list) {
      const mine = new Set([e.id, ...e.copies]);
      const emails = rels.filter((r) => mine.has(r.EventId)).map((r) => r.Relation?.Email).filter(Boolean);
      e.audience = e.withContact ? 'external' : audienceOf(emails, myDomain);
      if (!e.what && !e.accountIds.length) e.domains = customerDomains(emails, myDomain);
    }
  }
  for (const e of list) delete e.withContact;
  return list;
}

// Microsoft 365's Show as, in Salesforce's words, so both calendars' events say it the same way.
const GRAPH_SHOW_AS = { free: 'Free', tentative: 'Tentative', busy: 'Busy', oof: 'OutOfOffice', workingElsewhere: 'WorkingElsewhere' };

// Events from a Microsoft 365 calendar. Attendee domains other than my own help find the account.
async function graphEvents(req, calendarId, { from, to }) {
  const myDomain = String(req.session.sf.user.username || '').split('@')[1]?.toLowerCase();
  const events = await graphCal.events(from, to, [calendarId]);
  const list = events.map((e) => {
    const others = (e.attendees || []).filter((a) => !a.me && a.email && !a.email.toLowerCase().endsWith('@' + myDomain));
    return {
      id: e.id, copies: [], sfEvent: false,
      subject: e.title || '(no subject)', title: cleanSubject(e.title) || '(no subject)', start: e.start, end: e.end,
      allDay: !!e.allDay, date: e.date, lastDate: e.lastDate || null, minutes: null, location: e.location || '',
      description: e.notes || '', who: others.map((a) => a.name || a.email).join(', '), showAs: GRAPH_SHOW_AS[e.showAs] ?? (e.free ? 'Free' : ''),
      what: null, oppId: null, accountIds: [], calendar: e.calendar,
      domains: customerDomains(others.map((a) => a.email), myDomain),
      audience: audienceOf((e.attendees || []).filter((a) => !a.me).map((a) => a.email), myDomain),
      graphId: e.graphId, isOrganizer: e.isOrganizer, recurring: e.recurring, declined: !!e.declined,
      noDs: (e.categories || []).some((c) => String(c).toLowerCase() === NO_DS_CATEGORY.toLowerCase()),
      dsLinks: e.dsLinks || [],
      attendeeCount: (e.attendees || []).filter((a) => !a.me).length,
      // For the event panel: who organized it and who's invited, and its Teams link.
      organizer: e.organizer || '', joinUrl: e.joinUrl || '',
      people: (e.attendees || []).filter((a) => !a.me).slice(0, 100).map((a) => a.name || a.email).filter(Boolean),
    };
  }).sort((a, b) => String(a.start).localeCompare(String(b.start)));
  list.note = events.note; // why there are none, when the reader says
  return list;
}

// Meetings synced into Salesforce (e.g. by Outreach) carry the account and opportunity. For each Microsoft 365
// event, find the Salesforce event at the same start with the same or a similar subject (or the only one
// at that start) and use its links for matching and to preselect the opportunity.
const simpleSubject = (s) => cleanSubject(s).toLowerCase().replace(/[^a-z0-9&]+/g, ' ').trim();

// One meeting has a different Id in each calendar (Outlook add-in, Mac, Microsoft 365, Salesforce), so each
// event also gets a key of its own from its start and subject, "mt_" plus a hash, among its copies. Marks
// ("No Deal Support needed", and the Deal Support created from it) are saved under it too, so the Outlook
// add-in and Calendar agree whichever calendar they read.
function meetingKey(e) {
  const when = e.allDay ? `d:${e.date}` : `t:${Number.isNaN(Date.parse(e.start)) ? e.start : new Date(Date.parse(e.start)).toISOString()}`;
  // A later day of an event over several days (see splitDays) is a meeting of its own, with a Deal Support of its own.
  return 'mt_' + sha1Hex(`${when}|${simpleSubject(e.subject)}${e.part?.n > 1 ? `|day:${e.date}` : ''}`).slice(0, 24);
}

// An event over several days becomes one event per day in the range (d0 to d1), as each day needs a Deal Support of
// its own. The first day keeps the event's Id and copies, so Deal Supports and marks made before stay with it; each
// later day gets an Id (a key, "mt_") and copies of its own. baseId is the event's own Id, for opening and changing
// it; part says which day it is ({ n, of, first: the event's first date }). dayOf(iso): the calendar date of a time.
function splitDays(events, { d0, d1 }, dayOf) {
  const out = [];
  for (const e of events) {
    const last = e.allDay ? e.lastDate : e.end && dayOf(new Date(Date.parse(String(e.end).replace(/\+0000$/, 'Z')) - 1).toISOString());
    if (!last || !e.date || last <= e.date) { out.push(e); continue; }
    const days = [];
    for (let d = e.date; d <= last && days.length < 62; d = addDaysIso(d, 1)) days.push(d);
    days.forEach((d, i) => {
      if (d < d0 || d > d1) return;
      const part = { n: i + 1, of: days.length, first: e.date };
      out.push(i === 0 ? { ...e, baseId: e.id, part }
        : { ...e, id: 'mt_' + sha1Hex(`${e.id}|day:${d}`).slice(0, 24), baseId: e.id, copies: [], date: d, part, sfEventId: undefined });
    });
  }
  return out;
}
function addMeetingKeys(events) {
  for (const e of events) e.copies = [...new Set([...e.copies, meetingKey(e)])];
}

// The calendar Calendar last showed, so the Outlook add-in matches against the same meetings.
const CAL_SOURCE_SETTING = 'calendarSource';

// My meetings in a range from that calendar (Salesforce when it's that, unknown or can't be read), with
// Salesforce links borrowed and meeting keys added, as Calendar has them.
async function calendarEvents(req, range) {
  const source = store.getSetting(orgOf(req), CAL_SOURCE_SETTING)?.source;
  let events = null;
  if (isGraphSource(source)) {
    events = await graphEvents(req, source, range).catch(() => null);
    if (events) await borrowSalesforceLinks(req, events, range);
  }
  events ||= await salesforceEvents(req, range).catch(() => []);
  addMeetingKeys(events);
  return events;
}

async function borrowSalesforceLinks(req, events, range) {
  const sfEvents = await salesforceEvents(req, range).catch(() => []);
  const simple = simpleSubject;
  for (const e of events) {
    const at = Date.parse(e.start);
    const same = sfEvents.filter((x) => x.allDay === e.allDay && (e.allDay ? x.date === e.date : Date.parse(x.start) === at));
    const a = simple(e.subject);
    const named = same.find((x) => { const b = simple(x.subject); return a && b && (a === b || a.includes(b) || b.includes(a)); });
    const hit = named || (same.length === 1 ? same[0] : null);
    if (!hit) continue;
    // The same meeting by name: its Salesforce records count as copies, so "No Deal Support needed" (and a
    // Deal Support created from it) set in the Outlook add-in, Calendar or the Salesforce calendar show in all.
    if (named) e.copies = [...new Set([...e.copies, hit.id, ...hit.copies])];
    e.accountIds = hit.accountIds;
    e.oppId = hit.oppId;
    e.what = hit.what;
    e.sfEventId = hit.id;
    // The Salesforce copy's subject and notes name and describe the Deal Support, and its invitees
    // count too: anyone outside the company on either copy makes it customer-facing.
    e.sf = { title: hit.title, description: hit.description };
    e.audience = e.audience === 'external' || hit.audience === 'external' ? 'external' : e.audience || hit.audience;
  }
}

// The calendars besides Salesforce's, for the source picker: "graph" is the Microsoft 365 sign-in state and its
// calendars, with an error message when they couldn't be listed.
api.get('/calendar/sources', wrap(async (req, res) => {
  const info = { platform: host.platform };
  if (graphCal) {
    const st = graphCal.status();
    info.graph = { ...st, canMark: MARK_ENABLED, calendars: [] };
    if (st.signedIn) {
      try { info.graph.calendars = await graphCal.calendars(); } catch (err) { info.graph.error = err.message; }
    }
  }
  res.json(info);
}));

// Microsoft 365 sign-in (device code): start it, check on it, or forget the account.
api.post('/graph/signin', wrap(async (req, res) => {
  if (!graphCal) throw new HttpError(404, 'Microsoft 365 calendars aren\'t offered here.');
  res.json(await graphCal.startSignIn());
}));
api.get('/graph/status', (req, res) => res.json(graphCal ? graphCal.status() : { signedIn: false }));
api.post('/graph/signout', (req, res) => { graphCal?.signOut(); res.json({ ok: true }); });

// Tag meetings in Outlook (Microsoft 365) as the add-in does for the meeting open in it: green Deal Support category
// on meetings that have one (tag 'ds', the default), gray No DS Required on those marked as needing none ('none'),
// neither ('clear'), or no Deal Support one ('unlinked'). events: [{ start, allDay, date, subject, tag }] from one range.
const NO_DS_CATEGORY = 'No DS Required';
api.post('/graph/mark', wrap(async (req, res) => {
  if (!graphCal || !MARK_ENABLED) throw new HttpError(404, 'Marking meetings in Outlook isn\'t turned on (SF_DESK_OUTLOOK_MARK).');
  const from = isoDateTime(req.body?.from), to = isoDateTime(req.body?.to);
  const name = String(req.body?.category || 'Deal Support').trim().slice(0, 255) || 'Deal Support';
  const tags = { ds: { name, color: 'preset4' }, none: { name: NO_DS_CATEGORY, color: 'preset12' } };
  const events = (Array.isArray(req.body?.events) ? req.body.events : []).slice(0, 500).map((e) => ({
    start: String(e?.start || '').replace(/\+0000$/, 'Z'), allDay: !!e?.allDay,
    date: /^\d{4}-\d{2}-\d{2}$/.test(e?.date) ? e.date : '', subject: String(e?.subject || '').slice(0, 500),
    tag: ['ds', 'none', 'clear', 'unlinked'].includes(e?.tag) ? e.tag : 'ds',
    links: Array.isArray(e?.links) ? e.links.slice(0, 62).filter((l) => /^\d{4}-\d{2}-\d{2}$/.test(l?.date) && /^[A-Za-z0-9]{15,18}$/.test(l?.id))
      .map((l) => ({ date: l.date, id: l.id })) : undefined,
  }));
  res.json(events.length ? await graphCal.markCategory(from, to, events, tags) : { marked: 0, already: 0, notFound: 0, failed: 0 });
}));

// Calendar events for a range, each marked as covered by a Deal Support or not. source is
// "salesforce" (default) or a Microsoft 365 calendar ("graph:" and its Id). from/to: the range's start and end as UTC
// instants; d0/d1: its first and last local dates.
api.get('/calendar', wrap(async (req, res) => {
  const range = {
    from: isoDateTime(req.query.from), to: isoDateTime(req.query.to),
    d0: isoDate(req.query.d0), d1: isoDate(req.query.d1),
    tz: Math.max(-840, Math.min(840, Number(req.query.tz) || 0)),
  };
  const asked = String(req.query.source || 'salesforce').slice(0, 300);
  const source = isGraphSource(asked) ? asked : 'salesforce';
  const kind = `calendar:${source}:${range.d0}:${range.d1}`;
  store.saveSetting(orgOf(req), CAL_SOURCE_SETTING, { source });
  res.json(await withCacheFallback(req, res, async () => {
    const ds = await dealSupportMeta(req);
    const cm = await calendarMeta(req);
    let events = source === 'salesforce' ? await salesforceEvents(req, range) : await graphEvents(req, source, range);
    const note = events.note;
    // The day a timed event is on, in the calendar's time zone (tzName) rather than this computer's.
    const dayIn = zonedDay(req.query.tzName);
    if (dayIn) for (const e of events) if (!e.allDay && e.start) e.date = dayIn(e.start);
    if (source !== 'salesforce') await borrowSalesforceLinks(req, events, range);
    events = splitDays(events, range, dayIn || ((iso) => new Date(Date.parse(iso) - range.tz * 60_000).toISOString().slice(0, 10)));
    addMeetingKeys(events);

    const marks = store.eventMarks(orgOf(req), events.flatMap((e) => [e.id, ...e.copies]));
    const linkedIds = [...new Set([...Object.values(marks).map((m) => m.dsId), ...events.flatMap((e) => (e.dsLinks || []).map((l) => l.id))].filter(Boolean))];
    const [linked, mine] = await Promise.all([dealSupportsById(req, ds, linkedIds), myDealSupportsBetween(req, ds, cm, range.d0, range.d1)]);
    const linkedById = new Map(linked.map((r) => [r.Id, r]));
    if (source !== 'salesforce') syncDsLinks(req, events, marks, linkedById);

    // Covered: a Deal Support created from the event (or a copy of it), or one of mine on the same date
    // with the event's opportunity, the event's account, or the event's title as its name. Microsoft 365 events
    // have no Salesforce links, so for those the account is found from the title and attendee domains.
    // Marks saved before meetings had keys are copied to the key, so the Outlook add-in sees them too.
    for (const e of events) {
      const key = e.copies.find((id) => id.startsWith('mt_'));
      const old = [e.id, ...e.copies].map((id) => marks[id]).filter(Boolean);
      if (!key || marks[key] || !old.length) continue;
      const dsId = old.find((m) => m.dsId)?.dsId;
      if (dsId) store.linkEvent(orgOf(req), key, dsId);
      if (old.some((m) => m.skipped)) store.skipEvent(orgOf(req), key, true);
      marks[key] = { dsId: dsId || null, skipped: old.some((m) => m.skipped) };
    }
    if (source !== 'salesforce') syncNoDsTags(req, events, marks);
    const covers = coverEvents(req, events, marks, linkedById, mine);
    const out = events.map((e, i) => {
      const { oppId, ...shown } = e;
      return { ...shown, supports: covers[i], skipped: [e.id, ...e.copies].some((id) => marks[id]?.skipped) };
    });
    // My Deal Supports dated this week, for the list under the calendar, with the events each covers.
    const tm = await timeMeta(req).catch(() => null);
    const hoursF = tm?.hoursFields[0];
    const week = mine.map((r) => ({ Id: r.Id, Name: r.Name, date: r.date, activity: r.activity, hours: r.hours,
      oppName: r.oppName, accountName: r.accountNames[0] || '', events: out.filter((e) => e.supports.some((x) => x.Id === r.Id)).map((e) => e.id) }))
      .sort((a, b) => a.date.localeCompare(b.date) || String(a.Name).localeCompare(String(b.Name)));
    const data = { source, events: out, note: note || null, prefill: cm, week, weekHours: hoursF ? { label: hoursF.label, unit: hoursF.unit } : null,
      activityLabel: activityField(ds)?.label || null, dealSupport: { object: ds.object, label: ds.label, labelPlural: ds.labelPlural } };
    store.saveSetting(orgOf(req), kind, data);
    return data;
  }, () => {
    const saved = store.getSetting(orgOf(req), kind);
    return saved && { data: saved };
  }));
}));

// The Deal Supports created from a meeting on another device, from the meeting in Outlook (dsLinks, which
// markOutlook keeps there; a day of a meeting over several days takes the ones for its date). An event linked here
// to a Deal Support that still exists (in linkedById) keeps its link; one linked to a deleted one takes Outlook's.
// Updates `marks` to match.
function syncDsLinks(req, events, marks, linkedById) {
  const org = orgOf(req);
  for (const e of events) {
    const links = (e.dsLinks || []).filter((l) => (!e.part || l.date === e.date) && linkedById.has(l.id));
    const ids = [e.id, ...e.copies];
    if (!links.length || ids.some((x) => linkedById.has(marks[x]?.dsId))) continue;
    const dsId = links[0].id;
    for (const x of [e.id, ...e.copies.filter((c) => c.startsWith('mt_'))]) {
      store.linkEvent(org, x, dsId);
      marks[x] = { dsId, skipped: false };
    }
  }
}

// "No Deal Support needed" from Outlook, where every device (and Outlook itself) sees it: the "No DS Required"
// category (noDs) that markOutlook puts on Microsoft 365 meetings. When a meeting's category changed since this
// device last saw it (outlook_tags), another device changed it, and the local marks follow. When it didn't, any
// difference is this device's own mark, which the page sends to Outlook after loading. The days of an event over
// several days (see splitDays) share their meeting's category. Updates `marks` to match.
function syncNoDsTags(req, events, marks) {
  const org = orgOf(req);
  const meetings = new Map();
  for (const e of events) {
    if (typeof e.noDs !== 'boolean') continue;
    const id = e.baseId || e.id;
    if (!meetings.has(id)) meetings.set(id, []);
    meetings.get(id).push(e);
  }
  const seen = store.outlookTags(org, [...meetings.keys()]);
  for (const [id, days] of meetings) {
    const now = days[0].noDs, was = seen[id];
    if (was === now) continue;
    store.saveOutlookTag(org, id, now);
    // First seen with no category: the local mark stands (made before, or here), to be sent.
    if (was === undefined && !now) continue;
    const local = days.every((e) => [e.id, ...e.copies].some((x) => marks[x]?.skipped));
    if (local === now) continue;
    for (const e of days) {
      for (const x of [e.id, ...e.copies]) {
        store.skipEvent(org, x, now);
        marks[x] = { dsId: marks[x]?.dsId || null, skipped: now };
      }
    }
  }
}

// The Deal Supports covering each event. A Deal Support covers one meeting only: the one it was created
// from (or a copy of it), else the meeting that matches it best among mine on the same date: same opportunity,
// then the event's title as its name, then the event's account, then (for events from outside Salesforce,
// which have no links of their own unless borrowed) the account named in the title or by attendee domains.
// A meeting with a Deal Support created from it gets no matched ones. Ties go to the earlier meeting.
function coverEvents(req, events, marks, linkedById, mine) {
  const norm = (s) => cleanSubject(s).toLowerCase();
  const createdAll = events.map((e) => {
    const out = [];
    for (const id of [e.id, ...e.copies]) {
      const m = marks[id];
      if (m?.dsId && linkedById.has(m.dsId) && !out.some((x) => x.Id === m.dsId)) out.push({ ...linkedById.get(m.dsId), how: 'created' });
    }
    return out;
  });
  // One Deal Support per meeting: of several created from it, the first (from the event itself, then its copies).
  const created = createdAll.map((list) => list.slice(0, 1));
  // Taken: created from one of these events (even the ones not shown), or from another meeting outside them,
  // known by its key. Calendar Ids alone don't say that: a Microsoft 365 or Outlook event's Id can change when the
  // meeting is updated, which would leave its Deal Support matching nothing.
  const taken = new Set(createdAll.flat().map((r) => r.Id));
  const shown = new Set(events.flatMap((e) => [e.id, ...e.copies]));
  for (const [dsId, ids] of Object.entries(store.eventsOfDealSupports(orgOf(req), mine.map((r) => r.Id)))) {
    if (ids.some((id) => id.startsWith('mt_') && !shown.has(id))) taken.add(dsId);
  }
  const score = (e, r) => {
    if (r.date !== e.date) return 0;
    if (e.oppId && r.oppId === e.oppId) return 4;
    if (norm(r.Name) === norm(e.subject)) return 3;
    if (r.accountIds.some((a) => e.accountIds.includes(a))) return 2;
    return !e.sfEvent && (r.accountNames.some((n) => titleNamesAccount(e.title, n)) ||
      r.domains.some((d) => e.domains.some((x) => x === d || x.endsWith('.' + d) || domainLabel(x) === domainLabel(d)))) ? 1 : 0;
  };
  const pairs = [];
  events.forEach((e, i) => {
    if (created[i].length) return;
    for (const r of mine) {
      const s = !taken.has(r.Id) && score(e, r);
      if (s) pairs.push({ i, r, s, at: e.start || '' });
    }
  });
  pairs.sort((a, b) => b.s - a.s || String(a.at).localeCompare(String(b.at)) || a.i - b.i);
  const matched = events.map(() => null);
  for (const p of pairs) {
    if (matched[p.i] || taken.has(p.r.Id)) continue;
    matched[p.i] = { ...p.r, how: 'matched' };
    taken.add(p.r.Id);
  }
  return events.map((e, i) => created[i].length ? created[i] : matched[i] ? [matched[i]] : []);
}

// Event Ids: Salesforce Ids, or "gr_" (Microsoft 365), "ol_" (Outlook add-in) or "mt_" (a meeting's key, see
// meetingKey) plus a hash. "mac_", "ios_" and "win_" are from the device calendars SF Desk used to read, and
// stay valid for the marks saved under them.
function eventId(value) {
  const id = String(value || '');
  if (/^(mac|ios|win|gr|ol|mt)_[0-9a-f]{24}$/.test(id)) return id;
  return sfId(id);
}

// The meeting open in Outlook (sent by the add-in's task pane), as a calendar event like the Calendar
// tab's, with the account and opportunity of the Salesforce copy at the same time (e.g. synced by
// Outreach), the Deal Supports already covering it and what the create form prefills.
api.post('/outlook/event', wrap(async (req, res) => {
  const b = req.body || {};
  const str = (v, max) => String(v ?? '').slice(0, max);
  const start = isoDateTime(b.start), end = isoDateTime(b.end);
  const tz = Math.max(-840, Math.min(840, Number(b.tz) || 0));
  const subject = str(b.subject, 255);
  const date = b.allDay ? isoDate(b.date) : new Date(Date.parse(start) - tz * 60_000).toISOString().slice(0, 10);
  const myDomain = String(req.session.sf.user.username || '').split('@')[1]?.toLowerCase();
  const attendees = (Array.isArray(b.attendees) ? b.attendees : []).slice(0, 200)
    .map((a) => ({ name: str(a?.name, 120), email: str(a?.email, 254).toLowerCase() }));
  const others = attendees.filter((a) => a.email && !a.email.endsWith('@' + myDomain));
  // Occurrences of a recurring meeting share the series' itemId (Outlook for Mac), so theirs adds the start.
  const itemKey = str(b.itemId, 1000) ? (b.recurring ? `${str(b.itemId, 1000)}|${start}` : str(b.itemId, 1000)) : `${subject}|${start}`;
  const e = {
    id: 'ol_' + sha1Hex(itemKey).slice(0, 24),
    copies: [], sfEvent: false, recurring: !!b.recurring,
    subject: subject || '(no subject)', title: cleanSubject(subject) || '(no subject)', start, end,
    allDay: !!b.allDay, date, minutes: null, location: str(b.location, 255),
    description: str(b.body, 32000), who: others.map((a) => a.name || a.email).join(', '), showAs: '',
    what: null, oppId: null, accountIds: [], domains: customerDomains(others.map((a) => a.email), myDomain),
    audience: audienceOf(attendees.map((a) => a.email), myDomain), // I'm inside the company, so my own address doesn't change it
  };
  const ds = await dealSupportMeta(req);
  const cm = await calendarMeta(req);
  const to = Date.parse(end) > Date.parse(start) ? end : new Date(Date.parse(start) + 60_000).toISOString().replace(/\.\d+Z$/, 'Z');
  await borrowSalesforceLinks(req, [e], { from: start, to, d0: date, d1: date, tz });
  addMeetingKeys([e]);
  // Matched with the rest of that day's meetings, as on Calendar, so a Deal Support that belongs to another
  // meeting isn't shown here too. The same meeting in that calendar lends its Ids (and so its marks).
  const dayStart = Date.parse(`${date}T00:00:00Z`) + tz * 60_000;
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  const day = await calendarEvents(req, { from: iso(dayStart), to: iso(dayStart + 86_400_000), d0: date, d1: date, tz });
  const key = meetingKey(e);
  const twin = day.find((x) => x.copies.includes(key) || e.copies.some((id) => id === x.id));
  if (twin) e.copies = [...new Set([...e.copies, twin.id, ...twin.copies])];
  const list = [...day.filter((x) => x !== twin), e].sort((a, b) => String(a.start).localeCompare(String(b.start)));
  const marks = store.eventMarks(orgOf(req), list.flatMap((x) => [x.id, ...x.copies]));
  const linkedIds = [...new Set(Object.values(marks).map((m) => m.dsId).filter(Boolean))];
  const [linked, mine] = await Promise.all([dealSupportsById(req, ds, linkedIds),
    myDealSupportsBetween(req, ds, cm, date, date)]);
  const supports = coverEvents(req, list, marks, new Map(linked.map((r) => [r.Id, r])), mine)[list.indexOf(e)];
  res.json({ event: { ...e, supports, skipped: [e.id, ...e.copies].some((id) => marks[id]?.skipped) }, prefill: cm,
    dealSupport: { object: ds.object, label: ds.label, labelPlural: ds.labelPlural } });
}));

// Create a Deal Support from an event, on the opportunity the page picked, and remember the link.
api.post('/calendar/events/:id/deal-support', wrap(async (req, res) => {
  const evId = eventId(req.params.id);
  const oppId = sfId(req.body?.opportunityId);
  const me = sfId(req.session.sf.user.id);
  if (!/^(mac|ios|win|gr|ol|mt)_/.test(evId)) {
    const [ev] = await query(req, `SELECT Id FROM Event WHERE Id = '${evId}' AND OwnerId = '${me}'`);
    if (!ev) throw new HttpError(404, 'That event is not on your calendar.');
  }
  const ds = await dealSupportMeta(req);
  const cm = await calendarMeta(req);
  const extra = cm.userField && !cm.userField.onForm ? { [cm.userField.name]: me } : {};
  const rec = await createDealSupport(req, ds, oppId, req.body?.fields, extra);
  // Its copies too (other calendars' records and its key), so every calendar shows it as created from there.
  const copies = Array.isArray(req.body?.copies) ? req.body.copies.slice(0, 20) : [];
  for (const id of [evId, ...copies]) {
    try { store.linkEvent(orgOf(req), eventId(id), rec.Id); } catch { /* not an event Id: skip it */ }
  }
  res.status(201).json(rec);
}));

// A new meeting and its Deal Support, from a click on free time in Calendar: the Deal Support first (its
// required fields are what usually fails), then the meeting in the calendar shown (a Salesforce event on the
// opportunity, or a Microsoft 365 meeting without attendees), linked to it. A failed meeting leaves the
// Deal Support and says so in `warning`.
api.post('/calendar/new-event', wrap(async (req, res) => {
  const b = req.body || {};
  const subject = String(b.subject ?? '').trim().slice(0, 255);
  if (!subject) throw new HttpError(400, 'Give the meeting a title.');
  const start = isoDateTime(b.start), end = isoDateTime(b.end);
  const length = Date.parse(end) - Date.parse(start);
  if (!(length > 0)) throw new HttpError(400, 'The meeting has to end after it starts.');
  if (length > 24 * 3600_000) throw new HttpError(400, 'A meeting can last at most a day.');
  const source = isGraphSource(b.source) ? String(b.source).slice(0, 300) : 'salesforce';
  if (source !== 'salesforce' && !graphCal.status().canWrite) {
    throw new HttpError(403, 'Sign out of Microsoft 365 and sign in again, accepting updates to your calendar, to add meetings to it.');
  }
  const oppId = sfId(b.opportunityId);
  const me = sfId(req.session.sf.user.id);
  const ds = await dealSupportMeta(req);
  const cm = await calendarMeta(req);
  const extra = cm.userField && !cm.userField.onForm ? { [cm.userField.name]: me } : {};
  const rec = await createDealSupport(req, ds, oppId, b.fields, extra);

  let evId = null, warning = '';
  try {
    if (source === 'salesforce') {
      const created = await sf(req, 'POST', `/services/data/${API}/sobjects/Event`,
        { body: { Subject: subject, StartDateTime: start, EndDateTime: end, OwnerId: me, WhatId: oppId } });
      evId = sfId(created.id);
    } else {
      const utc = (iso) => ({ dateTime: iso.replace(/Z$/, '').slice(0, 19), timeZone: 'UTC' });
      evId = (await graphCal.createEvent(source, { subject, start: utc(start), end: utc(end), showAs: 'busy' })).id;
    }
  } catch (err) {
    warning = `The ${ds.label} was created, but the meeting couldn't be added to your calendar: ${err.message}`;
  }
  for (const id of [evId, meetingKey({ allDay: false, start, subject })].filter(Boolean)) store.linkEvent(orgOf(req), id, rec.Id);
  res.status(201).json({ dealSupport: rec, eventId: evId, warning });
}));

// Remove an event from its calendar: a Microsoft 365 meeting (graphId, as Calendar has it; for a meeting I
// organized, Microsoft cancels it for the attendees) or one of my Salesforce events. Then the Deal Supports
// Calendar shows on it (dealSupportIds) are deleted too, after the event, so a failed removal leaves them.
// Replies { deleted, failed: [{ id, error }] }.
api.post('/calendar/events/:id/remove', wrap(async (req, res) => {
  const evId = eventId(req.params.id);
  const dsIds = [...new Set((Array.isArray(req.body?.dealSupportIds) ? req.body.dealSupportIds : []).slice(0, 20).map((x) => sfId(x)))];
  const meta = dsIds.length ? await dealSupportMeta(req) : null;
  if (dsIds.length && !meta.canDelete) throw new HttpError(403, `Your Salesforce user can't delete ${meta.labelPlural}, so the event was left as it is.`);
  if (evId.startsWith('gr_')) {
    if (!graphCal) throw new HttpError(400, 'Microsoft 365 isn\'t set up.');
    await graphCal.deleteEvent(evId, String(req.body?.graphId || '').slice(0, 1000), { signature: signatureOf(req) });
  } else if (/^(mac|ios|win|ol|mt)_/.test(evId)) {
    throw new HttpError(400, 'Only Microsoft 365 meetings and Salesforce events can be removed here.');
  } else {
    const me = sfId(req.session.sf.user.id);
    const [ev] = await query(req, `SELECT Id FROM Event WHERE Id = '${evId}' AND OwnerId = '${me}'`);
    if (!ev) throw new HttpError(404, 'That event is not on your calendar.');
    await sf(req, 'DELETE', `/services/data/${API}/sobjects/Event/${evId}`);
  }
  let deleted = 0;
  const failed = [];
  for (const id of dsIds) {
    try {
      await sf(req, 'DELETE', `/services/data/${API}/sobjects/${meta.object}/${id}`);
      store.unlinkDealSupport(orgOf(req), id);
      deleted++;
    } catch (err) { failed.push({ id, error: err.message }); }
  }
  res.json({ ok: true, deleted, failed });
}));

// The event as the edit form shows it: a Microsoft 365 meeting (graphId, as Calendar has it; see
// graphCal.eventDetails) or one of my Salesforce events, with its invitees (changed in Salesforce, not here).
const EVENT_EDIT = ['Id', 'Subject', 'StartDateTime', 'EndDateTime', 'IsAllDayEvent', 'ActivityDate', 'DurationInMinutes', 'Location',
  'Description', 'ShowAs', 'IsPrivate', 'IsReminderSet', 'ReminderDateTime', 'WhatId', 'What.Name'];
async function myEvent(req, evId, fields) {
  const me = sfId(req.session.sf.user.id);
  const [ev] = await query(req, `SELECT ${fields.join(', ')} FROM Event WHERE Id = '${evId}' AND OwnerId = '${me}'`);
  if (!ev) throw new HttpError(404, 'That event is not on your calendar.');
  return ev;
}
const editableEvent = (evId) => {
  if (/^(mac|ios|win|ol|mt)_/.test(evId)) throw new HttpError(400, 'Only Microsoft 365 meetings and Salesforce events can be changed here.');
  if (evId.startsWith('gr_') && !graphCal) throw new HttpError(400, 'Microsoft 365 isn\'t set up.');
};
api.post('/calendar/events/:id/details', wrap(async (req, res) => {
  const evId = eventId(req.params.id);
  editableEvent(evId);
  if (evId.startsWith('gr_')) return res.json(await graphCal.eventDetails(evId, String(req.body?.graphId || '').slice(0, 1000)));
  const ev = await myEvent(req, evId, EVENT_EDIT);
  const invitees = await query(req, `SELECT Relation.Name, Relation.Email, Status FROM EventRelation WHERE EventId = '${evId}' AND IsInvitee = true`, 200)
    .catch(() => []);
  const days = Math.max(1, Math.round((ev.DurationInMinutes || 1440) / 1440));
  const end = ev.IsAllDayEvent ? new Date(Date.parse(ev.ActivityDate + 'T00:00:00Z') + days * 86_400_000).toISOString().slice(0, 10) : null;
  const iso = (s) => new Date(String(s).replace(/\+0000$/, 'Z')).toISOString();
  res.json({
    kind: 'salesforce', subject: ev.Subject || '', body: ev.Description || '', allDay: !!ev.IsAllDayEvent,
    start: ev.IsAllDayEvent ? ev.ActivityDate : iso(ev.StartDateTime), end: ev.IsAllDayEvent ? end : iso(ev.EndDateTime),
    location: ev.Location || '', showAs: ev.ShowAs || 'Busy', private: !!ev.IsPrivate,
    reminder: ev.IsReminderSet && ev.ReminderDateTime && !ev.IsAllDayEvent
      ? Math.max(0, Math.round((Date.parse(iso(ev.StartDateTime)) - Date.parse(iso(ev.ReminderDateTime))) / 60000)) : ev.IsReminderSet ? 15 : null,
    what: ev.WhatId ? { id: ev.WhatId, name: ev.What?.Name || '' } : null, isOrganizer: true,
    invitees: invitees.map((r) => ({ name: r.Relation?.Name || '', email: r.Relation?.Email || '', status: r.Status || '' })),
  });
}));

// The edit form's fields (`changes`): subject, body, allDay, start/end (UTC instants, or dates for all-day events with
// the end date exclusive), timeZone (the page's, for all-day Microsoft 365 meetings), location, showAs, reminder
// (minutes before, or null for none), private, and for Microsoft 365 also attendees ([{ email, name, type:
// required|optional }]), importance, categories, teams (make it a Teams meeting), responseRequested,
// allowNewTimeProposals and repeat ({ type: daily|weekdays|weekly|monthly|yearly, until, startDate }). Checked here;
// graphEventFields and salesforceEventFields turn them into each calendar's fields.
function eventChanges(changes) {
  const c = changes && typeof changes === 'object' ? changes : {};
  const has = (k) => Object.prototype.hasOwnProperty.call(c, k);
  const text = (v, max) => String(v ?? '').slice(0, max);
  const date = (v) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw new HttpError(400, 'Dates must be YYYY-MM-DD.'); return String(v); };
  if (has('subject') && !text(c.subject, 255).trim()) throw new HttpError(400, 'Give the event a title.');
  const allDay = has('allDay') ? !!c.allDay : null;
  let start = null, end = null;
  if (has('start') || has('end')) {
    if (!has('start') || !has('end') || allDay == null) throw new HttpError(400, 'Send the start, the end and whether it lasts all day together.');
    start = allDay ? date(c.start) : isoDateTime(c.start);
    end = allDay ? date(c.end) : isoDateTime(c.end);
    const length = Date.parse(end) - Date.parse(start);
    if (!(length > 0)) throw new HttpError(400, 'The event has to end after it starts.');
    if (length > 366 * 86_400_000) throw new HttpError(400, 'An event can last at most a year.');
  }
  const reminder = has('reminder') ? (c.reminder == null ? null : Math.max(0, Math.min(40_320, Math.round(Number(c.reminder) || 0)))) : undefined;
  return { c, has, text, date, allDay, start, end, reminder };
}

function graphEventFields({ c, has, text, date, allDay, start, end, reminder }) {
  const p = {};
  if (has('subject')) p.subject = text(c.subject, 255).trim();
  if (has('body')) p.body = { contentType: 'text', content: text(c.body, 32000) };
  if (start) {
    const tz = /^[A-Za-z0-9_+\-/]{1,64}$/.test(String(c.timeZone || '')) ? String(c.timeZone) : 'UTC';
    p.isAllDay = allDay;
    p.start = allDay ? { dateTime: `${start}T00:00:00`, timeZone: tz } : { dateTime: start.replace(/Z$/, '').slice(0, 19), timeZone: 'UTC' };
    p.end = allDay ? { dateTime: `${end}T00:00:00`, timeZone: tz } : { dateTime: end.replace(/Z$/, '').slice(0, 19), timeZone: 'UTC' };
  }
  if (has('location')) p.location = { displayName: text(c.location, 255) };
  if (has('attendees')) {
    p.attendees = (Array.isArray(c.attendees) ? c.attendees : []).slice(0, 500).map((a) => {
      const email = text(a?.email, 254).trim();
      if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) throw new HttpError(400, `"${email}" isn't an email address.`);
      return { emailAddress: { address: email, name: text(a?.name, 120).trim() || email }, type: a?.type === 'optional' ? 'optional' : 'required' };
    });
  }
  if (has('showAs')) {
    if (!['free', 'tentative', 'busy', 'oof', 'workingElsewhere'].includes(c.showAs)) throw new HttpError(400, 'Unknown Show as.');
    p.showAs = c.showAs;
  }
  if (reminder !== undefined) {
    p.isReminderOn = reminder != null;
    if (reminder != null) p.reminderMinutesBeforeStart = reminder;
  }
  if (has('private')) p.sensitivity = c.private ? 'private' : 'normal';
  if (has('importance')) p.importance = ['low', 'normal', 'high'].includes(c.importance) ? c.importance : 'normal';
  if (has('categories')) p.categories = (Array.isArray(c.categories) ? c.categories : []).slice(0, 25).map((x) => text(x, 255).trim()).filter(Boolean);
  if (c.teams) p.isOnlineMeeting = true;
  if (has('responseRequested')) p.responseRequested = !!c.responseRequested;
  if (has('allowNewTimeProposals')) p.allowNewTimeProposals = !!c.allowNewTimeProposals;
  if (has('repeat')) {
    const r = c.repeat || {};
    const first = date(r.startDate);
    const d = new Date(first + 'T00:00:00Z');
    const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const pattern = {
      daily: { type: 'daily', interval: 1 },
      weekdays: { type: 'weekly', interval: 1, daysOfWeek: DAYS.slice(1, 6), firstDayOfWeek: 'sunday' },
      weekly: { type: 'weekly', interval: 1, daysOfWeek: [DAYS[d.getUTCDay()]], firstDayOfWeek: 'sunday' },
      monthly: { type: 'absoluteMonthly', interval: 1, dayOfMonth: d.getUTCDate() },
      yearly: { type: 'absoluteYearly', interval: 1, dayOfMonth: d.getUTCDate(), month: d.getUTCMonth() + 1 },
    }[r.type];
    if (!pattern) throw new HttpError(400, 'Unknown repeat.');
    p.recurrence = { pattern, range: r.until ? { type: 'endDate', startDate: first, endDate: date(r.until) } : { type: 'noEnd', startDate: first } };
  }
  return p;
}

// `ev`: the event as it is (EVENT_EDIT fields), or {} for a new one.
function salesforceEventFields({ c, has, text, allDay, start, end, reminder }, ev) {
  const p = {};
  if (has('subject')) p.Subject = text(c.subject, 255).trim();
  if (has('body')) p.Description = text(c.body, 32000);
  if (has('location')) p.Location = text(c.location, 255);
  if (has('showAs')) {
    if (!['Busy', 'Free', 'OutOfOffice'].includes(c.showAs)) throw new HttpError(400, 'Unknown Show as.');
    p.ShowAs = c.showAs;
  }
  if (has('private')) p.IsPrivate = !!c.private;
  const isAllDay = allDay ?? !!ev.IsAllDayEvent;
  if (start) {
    p.IsAllDayEvent = allDay;
    if (allDay) { p.ActivityDate = start; p.DurationInMinutes = Math.round((Date.parse(end) - Date.parse(start)) / 60000); }
    else { p.StartDateTime = start; p.EndDateTime = end; }
  }
  // Salesforce keeps the reminder as a time, so it moves with the start. All-day events get none here.
  const sfIso = (s) => String(s).replace(/\+0000$/, 'Z');
  const startAt = isAllDay ? null : start || (ev.StartDateTime ? sfIso(ev.StartDateTime) : null);
  let before = reminder;
  if (before === undefined && start && ev.IsReminderSet && ev.ReminderDateTime && !ev.IsAllDayEvent) {
    before = (Date.parse(sfIso(ev.StartDateTime)) - Date.parse(sfIso(ev.ReminderDateTime))) / 60000;
  }
  if (before !== undefined) {
    p.IsReminderSet = before != null && !!startAt;
    if (p.IsReminderSet) p.ReminderDateTime = new Date(Date.parse(startAt) - before * 60000).toISOString().replace(/\.\d+Z$/, 'Z');
  }
  return p;
}

// Save changes from the edit form: `changes` (see eventChanges) holds only what changed. respond ({ action:
// accept|tentativelyAccept|decline, comment, send, propose: { start, end } }) answers an invitation, propose
// asking the organizer for a new time. A changed subject or start changes the
// event's key (and a Microsoft 365 meeting's id), so its marks (the Deal Support created from it, "No Deal Support
// needed") are copied to the new ones; `copies` are the other ids Calendar shows it under, and `now` ({ subject,
// start, allDay, date }) is the event after the change. Replies { id }.
api.post('/calendar/events/:id/update', wrap(async (req, res) => {
  const evId = eventId(req.params.id);
  editableEvent(evId);
  const b = req.body || {};
  const x = eventChanges(b.changes);
  const { text } = x;
  let id = evId;
  if (evId.startsWith('gr_')) {
    const graphId = text(b.graphId, 1000);
    const p = graphEventFields(x);
    const signature = signatureOf(req);
    if (Object.keys(p).length) id = (await graphCal.updateEvent(evId, graphId, p, { signature })).id;
    const r = b.respond;
    let proposedNewTime = null;
    if (r?.propose) {
      proposedNewTime = { start: isoDateTime(r.propose.start), end: isoDateTime(r.propose.end) };
      if (!(Date.parse(proposedNewTime.end) > Date.parse(proposedNewTime.start))) throw new HttpError(400, 'The new time has to end after it starts.');
    }
    if (r?.action) await graphCal.respondEvent(id, graphId, r.action, { comment: text(r.comment, 2000), sendResponse: r.send !== false, signature, proposedNewTime });
  } else {
    const p = salesforceEventFields(x, await myEvent(req, evId, EVENT_EDIT));
    if (Object.keys(p).length) await sf(req, 'PATCH', `/services/data/${API}/sobjects/Event/${evId}`, { body: p });
  }

  // The marks follow the event to its new id and key.
  const copies = (Array.isArray(b.copies) ? b.copies.slice(0, 20) : []).map((x) => { try { return eventId(x); } catch { return null; } }).filter(Boolean);
  const marks = Object.values(store.eventMarks(orgOf(req), [evId, ...copies]));
  const dsId = marks.find((m) => m.dsId)?.dsId;
  const skipped = marks.some((m) => m.skipped);
  const n = b.now || {};
  const key = n.subject && (n.start || n.date) ? meetingKey({ subject: text(n.subject, 255), allDay: !!n.allDay, start: text(n.start, 40), date: text(n.date, 10) }) : null;
  for (const x of [id, key].filter((x) => x && x !== evId && !copies.includes(x))) {
    if (dsId) store.linkEvent(orgOf(req), x, dsId);
    if (skipped) store.skipEvent(orgOf(req), x, true);
  }
  res.json({ ok: true, id });
}));

// A calendar event with no Deal Support, from the edit form's fields (see eventChanges; subject, start, end and
// allDay required) in the calendar shown: a Microsoft 365 meeting (attendees get invitations) or a Salesforce
// event of mine. Replies { id }.
api.post('/calendar/events', wrap(async (req, res) => {
  const b = req.body || {};
  const x = eventChanges(b.changes);
  if (!x.has('subject')) throw new HttpError(400, 'Give the event a title.');
  if (!x.start) throw new HttpError(400, 'Give the event a start and an end.');
  const source = isGraphSource(b.source) ? String(b.source).slice(0, 300) : 'salesforce';
  let id;
  if (source !== 'salesforce') {
    if (!graphCal?.status().canWrite) throw new HttpError(403, 'Sign out of Microsoft 365 and sign in again, accepting updates to your calendar, to add meetings to it.');
    id = (await graphCal.createEvent(source, { showAs: 'busy', ...graphEventFields(x) }, { signature: signatureOf(req) })).id;
  } else {
    const created = await sf(req, 'POST', `/services/data/${API}/sobjects/Event`,
      { body: { ...salesforceEventFields(x, {}), OwnerId: sfId(req.session.sf.user.id) } });
    id = sfId(created.id);
  }
  res.status(201).json({ id });
}));

// Mark an event as needing no Deal Support (skip: true), or undo that.
api.post('/calendar/events/:id/skip', (req, res) => {
  // copies: the other records of the same meeting the page shows as one event.
  const copies = Array.isArray(req.body?.copies) ? req.body.copies.slice(0, 20) : [];
  for (const id of [req.params.id, ...copies]) store.skipEvent(orgOf(req), eventId(id), !!req.body?.skip);
  res.json({ ok: true });
});

// ---------- Open opportunities (Deal Support picker) ----------

// Every open opportunity you can see, kept in the local database and refreshed from Salesforce
// when older than OPEN_OPPS_MAX_AGE (or on refresh=1). Type-ahead searches run on this copy.
const OPEN_OPPS_MAX_AGE = 4 * 3600_000;
const openOpps = new Map(); // org Id -> { at, records }

async function openOpportunities(req, refresh) {
  const org = orgOf(req);
  let cached = openOpps.get(org) || store.getSetting(org, 'openOpps');
  if (cached && !openOpps.has(org)) openOpps.set(org, cached);
  // v: copies saved before the price book was kept (v 2) are read again.
  if (cached && !refresh && cached.v === 2 && Date.now() - Date.parse(cached.at) < OPEN_OPPS_MAX_AGE) return cached;
  try {
    const recs = await query(req, 'SELECT Id, Name, AccountId, Account.Name, StageName, CloseDate, Owner.Name, Pricebook2.Name ' +
      'FROM Opportunity WHERE IsClosed = false ORDER BY Name ASC', 50000);
    cached = {
      v: 2,
      at: new Date().toISOString(),
      records: recs.map((o) => ({ Id: o.Id, Name: o.Name, AccountId: o.AccountId, Account: { Name: o.Account?.Name || '' },
        StageName: o.StageName, CloseDate: o.CloseDate, Owner: { Name: o.Owner?.Name || '' },
        Pricebook2: o.Pricebook2?.Name ? { Name: o.Pricebook2.Name } : null })),
    };
    store.saveSetting(org, 'openOpps', cached);
    openOpps.set(org, cached);
  } catch (err) {
    if (!(err.status >= 502) || !cached) throw err; // offline: keep using the saved copy
  }
  return cached;
}

// Contract renewals ("Acme - CON-21565 - Renewal") and Professional Services price book opportunities
// don't get Deal Supports, so the picker leaves them out unless it shows all opportunities (closed=1).
const noDealSupport = (o) => (/CON-/i.test(o.Name || '') && /renewal/i.test(o.Name || ''))
  || /professional services/i.test(o.Pricebook2?.Name || '');

// Type-ahead over the open opportunities: every word typed must appear in the opportunity or account
// name. Sorted by name; opportunities on the accounts in `accounts` (Ids) or named in `title` come first.
api.get('/opportunities/open', wrap(async (req, res) => {
  const opps = await openOpportunities(req, req.query.refresh === '1');
  const all = req.query.closed === '1';
  const at = opps.at, records = all ? opps.records : opps.records.filter((o) => !noDealSupport(o));
  const words = String(req.query.q || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const accounts = new Set(String(req.query.accounts || '').split(',').filter(Boolean));
  const title = String(req.query.title || '').slice(0, 300);
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  const matches = words.length
    ? records.filter((o) => { const t = `${o.Name} ${o.Account.Name}`.toLowerCase(); return words.every((w) => t.includes(w)); })
    : records;
  const hinted = (o) => accounts.has(o.AccountId) || (title && o.Account.Name && titleNamesAccount(title, o.Account.Name));
  // When neither the event's links nor its title point to an account, its attendees' email domains
  // (domains: customer ones only) are matched to accounts by website or contacts.
  const domains = String(req.query.domains || '').toLowerCase().split(',').filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)).slice(0, 10);
  let byDomain = [];
  if (domains.length && !records.some(hinted)) {
    const found = await accountsForDomains(req, domains);
    byDomain = [...new Map([...found].flatMap(([d, list]) => list.map((a) => [a.Id, { ...a, domain: d }]))).values()];
  }
  const domainIds = new Set(byDomain.map((a) => a.Id));
  const suggested = (o) => hinted(o) || domainIds.has(o.AccountId);
  const top = (accounts.size || title || domainIds.size) ? [...matches.filter(suggested), ...matches.filter((o) => !suggested(o))] : matches;
  // One open opportunity across the matched accounts: the page can preselect it.
  const onDomain = records.filter((o) => domainIds.has(o.AccountId));
  // closed=1 also searches closed opportunities live in Salesforce (they aren't kept locally): the words
  // typed, else the suggested accounts' closed ones. Most recently closed first.
  let closed = [], closedError;
  if (req.query.closed === '1') {
    const acctIds = [...new Set([...accounts, ...domainIds])].filter((id) => /^[a-zA-Z0-9]{15,18}$/.test(id)).slice(0, 50);
    const where = ['IsClosed = true'];
    if (words.length) where.push(...words.map((w) => `(Name LIKE '%${soqlLike(w)}%' OR Account.Name LIKE '%${soqlLike(w)}%')`));
    else if (acctIds.length) where.push(`AccountId IN (${acctIds.map((id) => `'${sfId(id)}'`).join(', ')})`);
    if (where.length > 1) {
      try {
        const recs = await query(req, 'SELECT Id, Name, AccountId, Account.Name, StageName, CloseDate, Owner.Name FROM Opportunity ' +
          `WHERE ${where.join(' AND ')} ORDER BY CloseDate DESC LIMIT ${limit}`, limit);
        closed = recs.map((o) => ({ Id: o.Id, Name: o.Name, AccountId: o.AccountId, Account: { Name: o.Account?.Name || '' },
          StageName: o.StageName, CloseDate: o.CloseDate, Owner: { Name: o.Owner?.Name || '' }, IsClosed: true }));
        const onHint = (o) => accounts.has(o.AccountId) || domainIds.has(o.AccountId);
        closed = [...closed.filter(onHint), ...closed.filter((o) => !onHint(o))];
      } catch (err) {
        if (err.status === 401) throw err;
        closedError = err.status >= 502 ? "Closed opportunities can't be searched while Salesforce can't be reached." : err.message;
      }
    }
  }
  res.json({ total: records.length, matched: matches.length, syncedAt: at, closedMatched: closed.length, closedError,
    domainAccounts: byDomain.length ? byDomain : undefined, pick: onDomain.length === 1 ? onDomain[0] : undefined,
    records: [...top.slice(0, limit).map((o) => ({ ...o, suggested: !!suggested(o) || undefined,
      via: !hinted(o) && domainIds.has(o.AccountId) ? 'domain' : undefined })),
    ...closed.map((o) => ({ ...o, suggested: (accounts.has(o.AccountId) || domainIds.has(o.AccountId)) || undefined }))] });
}));

// The activity done on a Deal Support: Requested Activity in Kerry's org, else a field labelled like it.
const activityField = (ds) => ds.fields.find((f) => f.name === 'Requested_SaaS_Activity__c') ||
  ds.fields.find((f) => /^(requested )?activity( type)?$/i.test(f.label.trim()) && f.type !== 'date' && f.type !== 'datetime');

// Deal Supports on an account and all its opportunities (everyone's, not just mine) dated on or after
// `since`, newest first, for the account screen. Uses My Time's date, hours and person fields.
api.get('/accounts/:id/deal-supports', wrap(async (req, res) => {
  const id = sfId(req.params.id);
  const since = isoDate(req.query.since);
  const ds = await dealSupportMeta(req);
  const tm = await timeMeta(req);
  const cm = await calendarMeta(req).catch(() => ({}));
  const date = tm.dateFields[0], hours = tm.hoursFields[0], who = tm.userFields.find((f) => f.rel) || null;
  const activity = activityField(ds);
  const onAccount = [cm.matchAccount && `${cm.matchAccount} = '${id}'`, tm.oppRel && `${tm.oppRel}.AccountId = '${id}'`].filter(Boolean);
  if (!onAccount.length) throw new HttpError(404, `Can't tell which ${ds.labelPlural} belong to an account.`);
  // Customer-facing and total hours when the object has them, else the time field alone as the total.
  const customer = ds.listHours.find((f) => !/^total/i.test(f.label)) || null;
  const total = ds.listHours.find((f) => /^total/i.test(f.label)) || null;
  const fields = ['Id', 'Name', date.name, hours.name, ...ds.listHours.map((f) => f.name), ds.oppField,
    ...(tm.oppRel ? [`${tm.oppRel}.Name`, `${tm.oppRel}.CreatedDate`] : []),
    ...(who ? [`${who.rel}.Name`] : []), ...(tm.roleField ? [tm.roleField] : []), ...(activity ? [activity.name] : [])];
  const from = date.type === 'datetime' ? `${since}T00:00:00Z` : since;
  const recs = await query(req, `SELECT ${[...new Set(fields)].join(', ')} FROM ${ds.object} ` +
    `WHERE (${onAccount.join(' OR ')}) AND ${date.name} >= ${from} ORDER BY ${date.name} DESC`, 5000);
  res.json({
    label: ds.label, labelPlural: ds.labelPlural, dateLabel: date.label, hoursLabel: hours.label, hoursUnit: hours.unit,
    customerLabel: customer?.label || null, totalLabel: total?.label || null,
    whoLabel: who?.label || null, activityLabel: activity?.label || null,
    records: recs.map((r) => ({ Id: r.Id, Name: r.Name, date: String(r[date.name] || '').slice(0, 10), hours: r[hours.name] ?? null,
      customer: customer ? r[customer.name] ?? null : null, total: total ? r[total.name] ?? null : null,
      oppId: r[ds.oppField] || null, oppName: tm.oppRel ? r[tm.oppRel]?.Name || '' : '',
      oppCreated: tm.oppRel ? r[tm.oppRel]?.CreatedDate || '' : '', who: who ? r[who.rel]?.Name || '' : '',
      role: tm.roleField ? r[tm.roleField] || '' : '',
      activity: activity ? String(r[activity.name] ?? '').split(';').join(', ') : '' })),
  });
}));

// Hidden records: local to this machine, never written to Salesforce. The page filters its
// lists with these ids and can show them again with "Show hidden".
api.get('/hidden', (req, res) => res.json(store.listHidden(orgOf(req))));

// The Accounts, Deals and My Time filters (BOAT, team, sales rep) and the Accounts sort and grouping, kept in the
// local database so they come back when SF Desk restarts.
const ACCT_PREF_KEYS = { boat: 'string', team: 'string', scope: 'string', mine: 'boolean', rep: 'string', repName: 'string',
  sortRecent: 'boolean', groupByRep: 'boolean', showHidden: 'boolean' };
api.get('/prefs/accounts', (req, res) => res.json(store.getSetting(orgOf(req), 'acctPrefs') || {}));
api.put('/prefs/accounts', (req, res) => {
  const prefs = {};
  for (const [k, type] of Object.entries(ACCT_PREF_KEYS)) {
    const v = req.body?.[k];
    if (typeof v === type) prefs[k] = type === 'string' ? v.slice(0, 255) : v;
  }
  store.saveSetting(orgOf(req), 'acctPrefs', prefs);
  res.json(prefs);
});

// The email signature (Settings), added to the end of the meeting invitations, updates, cancellations and replies
// SF Desk has Microsoft 365 send.
const SIGNATURE_MAX = 2000;
const signatureOf = (req) => String(store.getSetting(orgOf(req), 'emailSignature')?.text || '').trim();
api.get('/prefs/signature', (req, res) => res.json({ text: signatureOf(req), max: SIGNATURE_MAX }));
api.put('/prefs/signature', (req, res) => {
  const text = String(req.body?.text ?? '').replace(/\r\n?/g, '\n').replace(/\s+$/, '').slice(0, SIGNATURE_MAX);
  store.saveSetting(orgOf(req), 'emailSignature', { text });
  res.json({ text: text.trim(), max: SIGNATURE_MAX });
});

function hiddenIds(body) {
  const ids = Array.isArray(body?.ids) ? body.ids : [];
  if (!ids.length || ids.length > 500) throw new HttpError(400, 'Pick between 1 and 500 records');
  return ids.map(sfId);
}

api.post('/hidden', (req, res) => {
  const type = req.body?.type;
  if (type !== 'Account' && type !== 'Opportunity') throw new HttpError(400, 'type must be Account or Opportunity');
  const ids = hiddenIds(req.body);
  const names = req.body.names || {};
  store.hide(orgOf(req), type, ids.map((id) => ({ id, name: typeof names[id] === 'string' ? names[id].slice(0, 255) : null })));
  res.json(store.listHidden(orgOf(req)));
});

api.post('/hidden/remove', (req, res) => {
  store.unhide(orgOf(req), hiddenIds(req.body));
  res.json(store.listHidden(orgOf(req)));
});


// Puts the API on the host's router and returns it. deps:
//   router         express.Router() on the desktop, miniRouter() on the iPhone
//   store          the local SQLite copy (src/store.js)
//   refreshAccess  (req) renews req.session.sf's access token, or throws an HttpError(401)
//   version, platform, isMac, useCli (signing in with the Salesforce CLI's login)
//   fetch          for Salesforce calls (default: the global fetch)
//   graphCal       the Microsoft 365 calendar (src/graphCalendar.js), the one besides Salesforce's
//   cliLogin       () runs the Salesforce CLI's browser sign-in; signOut () forgets a login kept by the host
export function createApi(deps) {
  store = deps.store;
  graphCal = deps.graphCal || null;
  MARK_ENABLED = !!graphCal?.markEnabled;
  if (deps.fetch) doFetch = deps.fetch;
  host = deps;
  const router = deps.router;
  for (const [method, args] of routes) router[method](...args);
  router.use((err, req, res, next) => {
    const status = err.status || 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status === 500 ? 'Unexpected server error (see terminal)' : err.message });
  });
  return router;
}

async function loadUser(req) {
  const me = await sf(req, 'GET', '/services/oauth2/userinfo');
  req.session.sf.user = { id: me.user_id, orgId: me.organization_id, name: me.name, username: me.preferred_username };
}

export { HttpError, loadUser, sf, wrap };

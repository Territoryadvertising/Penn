// PAL Suite <-> QuickBooks Online
// Supabase Edge Function named "quickbooks". Paste this whole file into
// Supabase > Edge Functions > Deploy a new function > Via Editor.
// Keep "Verify JWT" ON (the default): only people signed in to PAL can call it.
//
// Secrets (Supabase > Edge Functions > Secrets):
//   QB_CLIENT_ID      from your Intuit app (Keys & credentials)
//   QB_CLIENT_SECRET  from your Intuit app
//   QB_REDIRECT_URI   your PAL web address exactly, e.g. https://your-pal.netlify.app/
//                     (add the same address under Redirect URIs in the Intuit app)
//   QB_ENV            "sandbox" while testing, "production" when live
//   QB_ITEM_NAME      optional, the QuickBooks product/service to use (default "Services")
//
// Actions (POST JSON {action, ...}):
//   status            -> {connected, company_name, env, refresh_expires_at}
//   connect_url       -> {url}  (open it; Intuit sends you back to PAL with ?code=...)
//   exchange          {code, realmId, state} -> {connected, company_name}
//   disconnect        -> {connected:false}
//   push_invoice      {invoice:{doc_number, customer_name, customer_email, txn_date, due_date, memo, lines:[{description, qty, rate, amount, service_date}]}}
//                     -> {qb_id, doc_number, existed}
//   invoice_status    {ids:[qb invoice ids]} -> {invoices:[{qb_id, total, balance}]}

import { createClient } from 'npm:@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

function secretKey(): string {
  const direct = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || Deno.env.get('SUPABASE_SECRET_KEY');
  if (direct) return direct;
  try {
    const all = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}');
    const first = Object.values(all)[0];
    if (typeof first === 'string') return first;
  } catch (_) { /* fall through */ }
  throw new Error('No Supabase secret key available to the function');
}

const env = (k: string, d = '') => Deno.env.get(k) || d;
const IS_PROD = env('QB_ENV', 'sandbox') === 'production';
const API = IS_PROD ? 'https://quickbooks.api.intuit.com' : 'https://sandbox-quickbooks.api.intuit.com';
const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const REVOKE_URL = 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke';
const AUTH_URL = 'https://appcenter.intuit.com/connect/oauth2';
const MINOR = '75';

const admin = () => createClient(env('SUPABASE_URL'), secretKey(), { auth: { persistSession: false } });
const basic = () => 'Basic ' + btoa(env('QB_CLIENT_ID') + ':' + env('QB_CLIENT_SECRET'));

async function tokenCall(params: Record<string, string>) {
  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { Authorization: basic(), Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const t = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('QuickBooks sign-in failed: ' + (t.error_description || t.error || r.status));
  return t;
}

async function saveTokens(db: any, t: any, extra: Record<string, unknown> = {}) {
  const now = Date.now();
  const row = {
    id: 1,
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    access_expires_at: new Date(now + (t.expires_in || 3600) * 1000).toISOString(),
    refresh_expires_at: new Date(now + (t.x_refresh_token_expires_in || 8640000) * 1000).toISOString(),
    updated_at: new Date().toISOString(),
    ...extra,
  };
  const { error } = await db.from('qb_connection').upsert(row);
  if (error) throw new Error('Could not save the QuickBooks connection: ' + error.message);
}

async function getConn(db: any) {
  const { data } = await db.from('qb_connection').select('*').eq('id', 1).maybeSingle();
  if (!data || !data.refresh_token || !data.realm_id) return null;
  // refresh a minute before the access token runs out
  if (!data.access_expires_at || new Date(data.access_expires_at).getTime() < Date.now() + 60000) {
    const t = await tokenCall({ grant_type: 'refresh_token', refresh_token: data.refresh_token });
    await saveTokens(db, t);
    data.access_token = t.access_token;
  }
  return data;
}

async function qb(conn: any, method: string, path: string, body?: unknown) {
  const sep = path.includes('?') ? '&' : '?';
  const r = await fetch(`${API}/v3/company/${conn.realm_id}/${path}${sep}minorversion=${MINOR}`, {
    method,
    headers: { Authorization: 'Bearer ' + conn.access_token, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.json().catch(() => ({}));
  if (!r.ok) {
    const f = t?.Fault?.Error?.[0];
    throw new Error('QuickBooks said: ' + (f ? `${f.Message}${f.Detail ? ' - ' + f.Detail : ''}` : r.status));
  }
  return t;
}
const q = (s: string) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
async function query(conn: any, sql: string) {
  const t = await qb(conn, 'GET', 'query?query=' + encodeURIComponent(sql));
  return t.QueryResponse || {};
}

async function findOrCreateCustomer(conn: any, name: string, email?: string) {
  const r = await query(conn, `select * from Customer where DisplayName = '${q(name)}'`);
  if (r.Customer && r.Customer[0]) return r.Customer[0];
  const body: any = { DisplayName: name.slice(0, 500) };
  if (email) body.PrimaryEmailAddr = { Address: email };
  return (await qb(conn, 'POST', 'customer', body)).Customer;
}

async function findOrCreateItem(conn: any) {
  const name = env('QB_ITEM_NAME', 'Services');
  const r = await query(conn, `select * from Item where Name = '${q(name)}'`);
  if (r.Item && r.Item[0]) return r.Item[0];
  // a service item needs an income account
  const acc = await query(conn, "select * from Account where AccountType = 'Income' maxresults 1");
  const a = acc.Account && acc.Account[0];
  if (!a) throw new Error('No income account found in QuickBooks to attach the "' + name + '" item to.');
  return (await qb(conn, 'POST', 'item', { Name: name, Type: 'Service', IncomeAccountRef: { value: a.Id } })).Item;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    const db = admin();
    // who is calling: must be a signed-in PAL user
    const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    const { data: u } = await db.auth.getUser(jwt);
    const user = u && u.user;
    if (!user) return json({ error: 'Sign in to PAL first.' }, 401);

    const body = await req.json().catch(() => ({}));
    const action = body.action;

    if (action === 'status') {
      const { data } = await db.from('qb_connection').select('realm_id,company_name,refresh_expires_at,refresh_token').eq('id', 1).maybeSingle();
      const ok = !!(data && data.refresh_token && data.realm_id && new Date(data.refresh_expires_at).getTime() > Date.now());
      return json({ connected: ok, company_name: ok ? data.company_name : null, env: IS_PROD ? 'production' : 'sandbox',
        refresh_expires_at: ok ? data.refresh_expires_at : null, configured: !!(env('QB_CLIENT_ID') && env('QB_CLIENT_SECRET') && env('QB_REDIRECT_URI')) });
    }

    if (action === 'connect_url') {
      if (!env('QB_CLIENT_ID') || !env('QB_REDIRECT_URI')) return json({ error: 'QuickBooks keys are not set in Supabase secrets yet.' }, 400);
      const state = crypto.randomUUID();
      await db.from('qb_oauth_state').delete().lt('created_at', new Date(Date.now() - 3600000).toISOString());
      await db.from('qb_oauth_state').insert({ state, user_id: user.id });
      const url = AUTH_URL + '?' + new URLSearchParams({
        client_id: env('QB_CLIENT_ID'), response_type: 'code', scope: 'com.intuit.quickbooks.accounting',
        redirect_uri: env('QB_REDIRECT_URI'), state,
      });
      return json({ url });
    }

    if (action === 'exchange') {
      const { code, realmId, state } = body;
      if (!code || !realmId || !state) return json({ error: 'Missing code from QuickBooks.' }, 400);
      const { data: st } = await db.from('qb_oauth_state').select('*').eq('state', state).maybeSingle();
      if (!st || st.user_id !== user.id) return json({ error: 'This QuickBooks sign-in link expired. Click Connect again.' }, 400);
      await db.from('qb_oauth_state').delete().eq('state', state);
      const t = await tokenCall({ grant_type: 'authorization_code', code, redirect_uri: env('QB_REDIRECT_URI') });
      await saveTokens(db, t, { realm_id: realmId, connected_by: user.email });
      let company = null;
      try {
        const conn = await getConn(db);
        const info = await qb(conn, 'GET', `companyinfo/${realmId}`);
        company = info?.CompanyInfo?.CompanyName || null;
        await db.from('qb_connection').update({ company_name: company }).eq('id', 1);
      } catch (_) { /* name is optional */ }
      return json({ connected: true, company_name: company });
    }

    if (action === 'disconnect') {
      const { data } = await db.from('qb_connection').select('refresh_token').eq('id', 1).maybeSingle();
      if (data && data.refresh_token) {
        await fetch(REVOKE_URL, { method: 'POST', headers: { Authorization: basic(), Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: data.refresh_token }) }).catch(() => null);
      }
      await db.from('qb_connection').delete().eq('id', 1);
      return json({ connected: false });
    }

    const conn = await getConn(db);
    if (!conn) return json({ error: 'QuickBooks is not connected. Open Invoices > Send to QuickBooks > Connect.' }, 400);

    if (action === 'push_invoice') {
      const inv = body.invoice || {};
      if (!inv.doc_number || !inv.customer_name || !Array.isArray(inv.lines) || !inv.lines.length)
        return json({ error: 'Invoice is missing a number, a customer or lines.' }, 400);
      // never create the same invoice twice
      const ex = await query(conn, `select * from Invoice where DocNumber = '${q(inv.doc_number)}'`);
      if (ex.Invoice && ex.Invoice[0]) return json({ qb_id: ex.Invoice[0].Id, doc_number: inv.doc_number, existed: true,
        total: ex.Invoice[0].TotalAmt, balance: ex.Invoice[0].Balance });
      const cust = await findOrCreateCustomer(conn, inv.customer_name, inv.customer_email);
      const item = await findOrCreateItem(conn);
      const doc: any = {
        DocNumber: String(inv.doc_number).slice(0, 21),
        CustomerRef: { value: cust.Id },
        Line: inv.lines.map((l: any) => {
          const amt = Math.round((Number(l.amount) || 0) * 100) / 100, qty = Number(l.qty) || 0, rate = Number(l.rate) || 0;
          const d: any = { ItemRef: { value: item.Id } };
          // QuickBooks rejects a line whose qty x rate is not exactly its amount; send the amount alone then
          if (qty && Math.abs(Math.round(qty * rate * 100) / 100 - amt) < 0.005) { d.Qty = qty; d.UnitPrice = rate; }
          if (l.service_date) d.ServiceDate = l.service_date;
          return { DetailType: 'SalesItemLineDetail', Amount: amt,
            Description: String(l.description || '').slice(0, 4000), SalesItemLineDetail: d };
        }),
      };
      if (inv.txn_date) doc.TxnDate = inv.txn_date;
      if (inv.due_date) doc.DueDate = inv.due_date;
      if (inv.memo) doc.CustomerMemo = { value: String(inv.memo).slice(0, 1000) };
      if (inv.customer_email) doc.BillEmail = { Address: inv.customer_email };
      const made = (await qb(conn, 'POST', 'invoice', doc)).Invoice;
      return json({ qb_id: made.Id, doc_number: made.DocNumber, existed: false, total: made.TotalAmt, balance: made.Balance });
    }

    if (action === 'invoice_status') {
      const ids: string[] = (body.ids || []).filter((x: unknown) => /^\d+$/.test(String(x))).slice(0, 500);
      if (!ids.length) return json({ invoices: [] });
      const out: any[] = [];
      for (let i = 0; i < ids.length; i += 100) {
        const chunk = ids.slice(i, i + 100).map((x) => `'${x}'`).join(',');
        const r = await query(conn, `select Id, DocNumber, TotalAmt, Balance from Invoice where Id in (${chunk}) maxresults 100`);
        (r.Invoice || []).forEach((v: any) => out.push({ qb_id: v.Id, doc_number: v.DocNumber, total: v.TotalAmt, balance: v.Balance }));
      }
      return json({ invoices: out });
    }

    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    return json({ error: (e as Error).message || String(e) }, 500);
  }
});

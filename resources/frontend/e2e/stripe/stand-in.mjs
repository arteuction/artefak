/**
 * Imitates the part of Stripe that this platform uses, for tests in a browser. No money moves, and nothing leaves the
 * computer. It answers as `api.stripe.com` only inside docker-compose.browser-test.yml, and takes one key only, which
 * the real Stripe does not know. A server with real people must never use it: here everybody can say "paid".
 *
 *   API_PORT (443) with CERTIFICATES/cert.pem and key.pem, for the API of the platform
 *   PAGE_PORT (12111), for the browser: the page of a checkout, the window of the bank, and the state for the test
 *   WEBHOOK_URL and WEBHOOK_SECRET, for the events that it sends, signed as Stripe does
 *
 * A request that the real Stripe would refuse has to be refused here too. An address that is missing here is a 404, and
 * the test finds it in `problems`.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';

const KEY = 'sk_test_stand_in';
const { API_PORT = '443', PAGE_PORT = '12111', CERTIFICATES = '.', WEBHOOK_URL, WEBHOOK_SECRET } = process.env;
if (!WEBHOOK_URL || !WEBHOOK_SECRET) throw new Error('WEBHOOK_URL and WEBHOOK_SECRET are needed');
const PAGE = `http://localhost:${PAGE_PORT}`;

const sessions = new Map();
const hidden = new Map(); // what a session keeps for its payment
const payments = new Map();
const refunds = [];
const events = [];
const answers = new Map(); // by idempotency key
const problems = [];
const now = () => Math.floor(Date.now() / 1000);
const id = (prefix) => `${prefix}_test_${randomBytes(12).toString('hex')}`;
const list = (data) => ({ object: 'list', data, has_more: false, url: '/v1' });

class Refusal extends Error {
  constructor(status, type, message, code) { super(message); Object.assign(this, { status, type, code }); }
}
const invalid = (message, code) => new Refusal(400, 'invalid_request_error', message, code);
const missing = (what) => new Refusal(404, 'invalid_request_error', `No such ${what}`, 'resource_missing');

/** `a[b][0]=1` as { a: { b: { 0: '1' } } }. */
function form(text) {
  const all = {};
  for (const [name, value] of new URLSearchParams(text)) {
    const path = name.replace(/\]/g, '').split('[');
    if (path.some((part) => ['__proto__', 'constructor', 'prototype'].includes(part))) throw invalid(`Received unknown parameter: ${name}`);
    const last = path.pop();
    path.reduce((at, part) => (at[part] ??= {}), all)[last] = value;
  }
  return all;
}
function only(body, known) {
  for (const name of Object.keys(body)) if (!known.includes(name)) throw invalid(`Received unknown parameter: ${name}`, 'parameter_unknown');
}
function cents(value, name) {
  if (!/^\d+$/.test(value ?? '') || Number(value) < 1) throw invalid(`Invalid integer: ${name}`);
  return Number(value);
}
function currency(value) {
  if (!/^[a-z]{3}$/.test(value ?? '')) throw invalid('Invalid currency');
  return value;
}

/** Stripe sends an event again until it is accepted. It may also send one twice, so this one always does. */
function send(type, object) {
  const event = { id: id('evt'), object: 'event', api_version: '2026-10-28.endive', created: now(), livemode: false, type, data: { object: structuredClone(object) } };
  events.push(event);
  const payload = JSON.stringify(event);
  const deliver = async () => {
    const at = now();
    const signature = `t=${at},v1=${createHmac('sha256', WEBHOOK_SECRET).update(`${at}.${payload}`).digest('hex')}`;
    const answer = await fetch(WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body: payload, signal: AbortSignal.timeout(20_000) });
    if (!answer.ok) throw new Error(`${answer.status} ${(await answer.text()).slice(0, 200)}`);
  };
  void (async () => {
    for (let left = 10, done = 0; left > 0 && done < 2; left--) {
      try { await deliver(); done++; } catch (error) {
        console.error(`${type} ${event.id}: ${error.message}`);
        if (left === 1) problems.push(`${type} was never accepted: ${error.message}`);
        await new Promise((next) => { setTimeout(next, 1000); });
      }
    }
  })();
}

function newPayment(values) {
  const payment = { id: id('pi'), object: 'payment_intent', amount_received: 0, amount_capturable: 0, created: now(), latest_charge: null, livemode: false, ...values };
  payment.client_secret = `${payment.id}_secret_${randomBytes(8).toString('hex')}`;
  payments.set(payment.id, payment);
  return payment;
}
const reserve = (payment) => {
  Object.assign(payment, { status: 'requires_capture', amount_capturable: payment.amount, latest_charge: id('ch') });
  send('payment_intent.amount_capturable_updated', payment);
};
const payment = (key) => payments.get(key) ?? (() => { throw missing(`payment_intent: '${key}'`); })();
const session = (key) => sessions.get(key) ?? (() => { throw missing(`checkout.session: '${key}'`); })();

const API = [
  ['POST', /^checkout\/sessions$/, (_, body) => {
    only(body, ['line_items', 'mode', 'success_url', 'cancel_url', 'client_reference_id', 'customer_email', 'metadata', 'payment_intent_data']);
    if (body.mode !== 'payment' || !/^https?:\/\//.test(body.success_url ?? '')) throw invalid('mode and success_url are needed');
    const items = Object.values(body.line_items ?? {});
    if (!items.length) throw invalid('line_items is needed');
    let [total, unit] = [0, null];
    for (const { price_data: price, quantity } of items) {
      if (!price?.product_data?.name) throw invalid('product_data[name] is needed');
      total += cents(price.unit_amount, 'unit_amount') * cents(quantity, 'quantity');
      unit = currency(price.currency);
    }
    if (total < 50) throw invalid('The total amount due must be at least €0.50', 'amount_too_small');
    const made = {
      id: id('cs'), object: 'checkout.session', status: 'open', payment_status: 'unpaid', payment_intent: null, mode: 'payment', created: now(), livemode: false,
      amount_total: total, currency: unit, success_url: body.success_url, cancel_url: body.cancel_url ?? null, client_reference_id: body.client_reference_id ?? null,
      customer_email: body.customer_email ?? null, metadata: body.metadata ?? {},
    };
    made.url = `${PAGE}/pay/${made.id}`;
    sessions.set(made.id, made);
    hidden.set(made.id, { name: items[0].price_data.product_data.name, metadata: body.payment_intent_data?.metadata ?? {} });
    return made;
  }],
  ['GET', /^checkout\/sessions\/(\w+)$/, ([key]) => session(key)],
  ['POST', /^checkout\/sessions\/(\w+)\/expire$/, ([key]) => {
    const one = session(key);
    if (one.status !== 'open') throw invalid(`Only Checkout Sessions with a status in ["open"] can be expired. This Checkout Session has a status of ${one.status}.`);
    return Object.assign(one, { status: 'expired', url: null });
  }],
  ['POST', /^payment_intents$/, (_, body) => {
    only(body, ['amount', 'currency', 'payment_method', 'allowed_payment_method_types', 'capture_method', 'confirm', 'metadata']);
    const amount = cents(body.amount, 'amount');
    if (amount < 50) throw invalid('Amount must be at least €0.50 eur', 'amount_too_small');
    if (body.capture_method !== 'manual' || body.confirm !== 'true') throw invalid('This stand-in only reserves money');
    const values = { amount, currency: currency(body.currency), capture_method: 'manual', metadata: body.metadata ?? {}, payment_method: body.payment_method };
    switch (body.payment_method) {
      case 'pm_card_visa': { const made = newPayment(values); reserve(made); return made; }
      case 'pm_card_threeDSecure2Required': return newPayment({ ...values, status: 'requires_action' });
      case 'pm_card_chargeDeclined': throw new Refusal(402, 'card_error', 'Your card was declined.', 'card_declined');
      default: throw missing(`PaymentMethod: '${body.payment_method}'`);
    }
  }],
  ['GET', /^payment_intents\/search$/, (_, { query = '' }) => {
    const [, site] = /metadata\["site"\]:"([^"]*)"/.exec(query) ?? [];
    const [, before] = /created<(\d+)/.exec(query) ?? [];
    if (!query.includes('status:"requires_capture"') || !site || !before) throw invalid(`This search is not known here: ${query}`);
    return { ...list([...payments.values()].filter((one) => one.status === 'requires_capture' && one.metadata.site === site && one.created < Number(before))), object: 'search_result', next_page: null };
  }],
  ['GET', /^payment_intents\/(\w+)$/, ([key]) => payment(key)],
  ['POST', /^payment_intents\/(\w+)\/capture$/, ([key], body) => {
    only(body, ['amount_to_capture']);
    const one = payment(key);
    if (one.status !== 'requires_capture') throw invalid(`This PaymentIntent could not be captured because it has a status of ${one.status}.`, 'payment_intent_unexpected_state');
    const amount = body.amount_to_capture ? cents(body.amount_to_capture, 'amount_to_capture') : one.amount;
    if (amount > one.amount_capturable) throw invalid('The amount to capture is greater than the amount that can be captured.');
    Object.assign(one, { status: 'succeeded', amount_received: amount, amount_capturable: 0 });
    send('payment_intent.succeeded', one);
    return one;
  }],
  ['POST', /^payment_intents\/(\w+)\/cancel$/, ([key]) => {
    const one = payment(key);
    if (['succeeded', 'canceled'].includes(one.status)) throw invalid(`You cannot cancel this PaymentIntent because it has a status of ${one.status}.`, 'payment_intent_unexpected_state');
    return Object.assign(one, { status: 'canceled', amount_capturable: 0 });
  }],
  ['GET', /^refunds$/, (_, { charge }) => list(refunds.filter((one) => one.charge === charge))],
  ['GET', /^events$/, () => list([...events].reverse())],
  ['GET', /^balance_transactions$/, (_, { type }) => list(type === 'charge' ? [...payments.values()].filter((one) => one.amount_received).map((one) => ({ id: id('txn'), amount: one.amount_received })) : [])],
];

async function read(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

async function api(request, response) {
  const url = new URL(request.url, 'https://api.stripe.com');
  const answer = (status, body) => response.writeHead(status, { 'content-type': 'application/json', 'request-id': id('req') }).end(JSON.stringify(body));
  const text = await read(request);
  try {
    if (request.headers.authorization !== `Bearer ${KEY}`) throw new Refusal(401, 'invalid_request_error', 'Invalid API Key provided');
    const path = url.pathname.replace(/^\/v1\//, '');
    const [, pattern, act] = API.find(([method, known]) => method === request.method && known.test(path)) ?? [];
    if (!act) { problems.push(`${request.method} ${path} is not known here`); throw new Refusal(404, 'invalid_request_error', `Unrecognized request URL (${request.method}: ${url.pathname})`); }
    const key = request.headers['idempotency-key'];
    const before = key && request.method === 'POST' ? answers.get(key) : undefined;
    if (before) {
      if (before.text !== path + text) throw new Refusal(400, 'idempotency_error', 'Keys for idempotent requests can only be used with the same parameters they were first used with.');
      return answer(200, before.body);
    }
    const body = act(pattern.exec(path).slice(1), request.method === 'POST' ? form(text) : form(url.search));
    if (key && request.method === 'POST') answers.set(key, { text: path + text, body: structuredClone(body) });
    return answer(200, body);
  } catch (error) {
    if (!(error instanceof Refusal)) { console.error(error); problems.push(String(error)); return answer(500, { error: { type: 'api_error', message: 'The stand-in has a mistake' } }); }
    const { status, type, message, code } = error;
    if (status === 400 && code !== 'payment_intent_unexpected_state') problems.push(`${request.method} ${url.pathname}: ${message}`);
    return answer(status, { error: { type, message, ...(code && { code }) } });
  }
}

const escape = (text) => String(text).replace(/[&<>"]/g, (sign) => `&#${sign.charCodeAt(0)};`);

/** For the browser and for the test. */
async function pages(request, response) {
  const url = new URL(request.url, PAGE);
  const [, what, key] = url.pathname.split('/');
  const answer = (status, body, headers = {}) => response.writeHead(status, { 'access-control-allow-origin': '*', ...headers }).end(body);
  const json = (body) => answer(200, JSON.stringify(body), { 'content-type': 'application/json' });
  try {
    await read(request);
    switch (`${request.method} ${what}`) {
      case 'GET pay': {
        const one = session(key);
        if (one.status !== 'open') return answer(410, 'This page has expired.');
        const amount = (one.amount_total / 100).toFixed(2);
        return answer(200, `<!doctype html><html lang="en"><title>Checkout</title><h1>${escape(hidden.get(one.id).name)}</h1><p>${amount} ${escape(one.currency.toUpperCase())}</p>`
          + `<form method="post"><button>Pay</button></form><a href="${escape(one.cancel_url)}">Back</a></html>`, { 'content-type': 'text/html; charset=utf-8' });
      }
      case 'POST pay': {
        const one = session(key);
        if (one.status !== 'open') return answer(410, 'This page has expired.');
        const paid = newPayment({ amount: one.amount_total, amount_received: one.amount_total, currency: one.currency, capture_method: 'automatic', metadata: hidden.get(one.id).metadata, status: 'succeeded', latest_charge: id('ch') });
        Object.assign(one, { status: 'complete', payment_status: 'paid', payment_intent: paid.id, url: null });
        send('payment_intent.succeeded', paid);
        send('checkout.session.completed', one);
        return answer(303, '', { location: one.success_url });
      }
      // The person says yes in the window of the bank.
      case 'POST confirm': {
        const one = [...payments.values()].find(({ client_secret }) => client_secret === key);
        if (one?.status !== 'requires_action') return answer(409, 'There is nothing to confirm.');
        reserve(one);
        return json({ status: one.status });
      }
      // Somebody of the staff gives money back in the dashboard of Stripe: /refund/<payment>?cents=100
      case 'POST refund': {
        const one = payment(key);
        const charge = { id: one.latest_charge, object: 'charge', payment_intent: one.id, amount: one.amount_received, currency: one.currency };
        const back = refunds.filter((refund) => refund.charge === charge.id).reduce((sum, refund) => sum + refund.amount, 0) + cents(url.searchParams.get('cents'), 'cents');
        if (back > charge.amount) return answer(400, 'This is more than was paid.');
        const refund = { id: id('re'), object: 'refund', amount: Number(url.searchParams.get('cents')), currency: one.currency, charge: charge.id, payment_intent: one.id, status: 'succeeded', reason: null, metadata: {}, created: now() };
        refunds.unshift(refund);
        send('refund.created', refund);
        send('charge.refunded', { ...charge, amount_refunded: back, refunded: back === charge.amount });
        return json(refund);
      }
      case 'GET state': return json({ sessions: [...sessions.values()], payments: [...payments.values()], refunds, problems });
      case 'GET health': return answer(200, 'ok');
      default: return answer(404, 'Not found');
    }
  } catch (error) {
    return answer(error instanceof Refusal ? error.status : 500, error.message);
  }
}

https({ cert: readFileSync(`${CERTIFICATES}/cert.pem`), key: readFileSync(`${CERTIFICATES}/key.pem`) }, api).listen(Number(API_PORT));
http(pages).listen(Number(PAGE_PORT), () => console.log(`The stand-in for Stripe listens on ${API_PORT} and ${PAGE_PORT}`));

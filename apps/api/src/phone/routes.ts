// HTTP for phone calls. Everything is per session: the number, alerts, reminders and the call log belong to the
// session cookie that made them, and writes need the CSRF header like every other mutation.
//
//   GET    /api/v1/phone                 status (masked number, armed alerts, pending reminders, last calls)
//   PUT    /api/v1/phone/number          { number }   save the number (international form)
//   DELETE /api/v1/phone/number          forget it (cancels its alerts and reminders)
//   POST   /api/v1/phone/alerts          { seriesKey, price, label }   phone me when the price crosses this
//   DELETE /api/v1/phone/alerts/:id
//   POST   /api/v1/phone/alerts/remove   { seriesKey, price }   cancel by level (the chart's bell turned off)
//   POST   /api/v1/phone/reminders       { minutes, text }
//   DELETE /api/v1/phone/reminders/:id
//   POST   /api/v1/phone/test            a short call that proves the setup works
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { RateLimiter } from '../auth.ts';
import { ApiError, notFound, parseOr400 } from '../errors.ts';
import type { Services } from '../routes.ts';
import type { PhoneService } from './service.ts';

const NumberBody = z.strictObject({ number: z.string().trim().min(6).max(32) });
const AlertBody = z.strictObject({ seriesKey: z.string().min(1).max(120), price: z.string().min(1).max(40), label: z.string().max(80).default('') });
const RemoveAlertBody = z.strictObject({ seriesKey: z.string().min(1).max(120), price: z.string().min(1).max(40) });
const ReminderBody = z.strictObject({ minutes: z.number().int().min(1).max(1440), text: z.string().max(200).default('') });
const IdParam = z.strictObject({ id: z.string().min(1).max(64) });

export function registerPhoneRoutes(app: FastifyInstance, s: Services, phone: PhoneService): void {
  // Writes per session per minute: plenty for a person, too few to probe numbers.
  const writes = new RateLimiter(20, 60_000);
  const take = (sessionId: string) => {
    if (!writes.take(sessionId)) throw new ApiError('RATE_LIMITED', 'Too many phone changes; wait a minute.', { retryAfterSeconds: 60 });
  };

  app.get('/api/v1/phone', async (req) => {
    const ctx = s.sessions.requireRead(req);
    if (ctx.share) throw new ApiError('OPERATION_FORBIDDEN', 'A shared link cannot see phone settings.');
    return { requestId: req.id, ...phone.status(ctx.sessionId) };
  });

  app.put('/api/v1/phone/number', async (req) => {
    const ctx = s.sessions.requireWrite(req);
    take(ctx.sessionId);
    const { number } = parseOr400(NumberBody, req.body);
    phone.setNumber(ctx.sessionId, number);
    return { requestId: req.id, ...phone.status(ctx.sessionId) };
  });

  app.delete('/api/v1/phone/number', async (req) => {
    const ctx = s.sessions.requireWrite(req);
    phone.clearNumber(ctx.sessionId);
    return { requestId: req.id, ...phone.status(ctx.sessionId) };
  });

  app.post('/api/v1/phone/alerts', async (req) => {
    const ctx = s.sessions.requireWrite(req);
    take(ctx.sessionId);
    const body = parseOr400(AlertBody, req.body);
    const alert = await phone.armAlert(ctx.sessionId, body);
    return { requestId: req.id, alert, ...phone.status(ctx.sessionId) };
  });

  app.post('/api/v1/phone/alerts/remove', async (req) => {
    const ctx = s.sessions.requireWrite(req);
    const body = parseOr400(RemoveAlertBody, req.body);
    phone.cancelAlertAt(ctx.sessionId, body.seriesKey, body.price);
    return { requestId: req.id, ...phone.status(ctx.sessionId) };
  });

  app.delete('/api/v1/phone/alerts/:id', async (req) => {
    const ctx = s.sessions.requireWrite(req);
    const { id } = parseOr400(IdParam, req.params);
    if (!phone.cancelAlert(ctx.sessionId, id)) throw notFound('Phone alert');
    return { requestId: req.id, ...phone.status(ctx.sessionId) };
  });

  app.post('/api/v1/phone/reminders', async (req) => {
    const ctx = s.sessions.requireWrite(req);
    take(ctx.sessionId);
    const body = parseOr400(ReminderBody, req.body);
    const reminder = phone.addReminder(ctx.sessionId, body);
    return { requestId: req.id, reminder, ...phone.status(ctx.sessionId) };
  });

  app.delete('/api/v1/phone/reminders/:id', async (req) => {
    const ctx = s.sessions.requireWrite(req);
    const { id } = parseOr400(IdParam, req.params);
    if (!phone.cancelReminder(ctx.sessionId, id)) throw notFound('Reminder');
    return { requestId: req.id, ...phone.status(ctx.sessionId) };
  });

  app.post('/api/v1/phone/test', async (req) => {
    const ctx = s.sessions.requireWrite(req);
    take(ctx.sessionId);
    const call = await phone.testCall(ctx.sessionId);
    return { requestId: req.id, call, ...phone.status(ctx.sessionId) };
  });
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { publicationWindow } from '../src/domain/rules.mjs';

const allowed = (sent, at, group) => publicationWindow(sent, Date.parse(at), group).allowed;

test('janela padrão abre e fecha no horário de Brasília', () => {
  assert.equal(allowed([], '2026-10-18T10:59:59Z'), false);
  assert.equal(allowed([], '2026-10-18T11:00:00Z'), true);
  assert.equal(allowed([], '2026-10-19T00:59:59Z'), true);
  assert.equal(allowed([], '2026-10-19T01:00:00Z'), false);
});

test('intervalo exige os minutos completos do grupo', () => {
  const sent = [{ sent_at: '2026-10-18T14:00:30Z' }];
  assert.equal(allowed(sent, '2026-10-18T15:00:29Z'), false);
  assert.equal(allowed(sent, '2026-10-18T15:00:30Z'), true);
  const group = { start_minute: 0, end_minute: 0, interval_minutes: 5 };
  assert.equal(allowed(sent, '2026-10-18T14:05:29Z', group), false);
  assert.equal(allowed(sent, '2026-10-18T14:05:30Z', group), true);
});

test('histórico extenso não cria teto diário e a janela continua em Brasília', () => {
  const sent = Array.from({ length: 1500 }, (_, i) => ({
    sent_at: new Date(Date.parse('2026-01-01T12:00:00Z') + i * 3600000).toISOString(),
  }));
  sent.push(...Array.from({ length: 11 }, () => ({ sent_at: '2026-10-18T12:00:00Z' })));
  // 00:30 UTC ainda pertence ao dia anterior em Brasília.
  sent.unshift({ sent_at: '2026-10-19T00:30:00Z' });
  assert.equal(allowed(sent, '2026-10-19T00:45:00Z'), false);
  assert.equal(allowed(sent, '2026-10-19T12:00:00Z'), true);
});

test('janela noturna atravessa a meia-noite e início igual ao fim libera o dia todo', () => {
  const night = { start_minute: 22 * 60, end_minute: 2 * 60, interval_minutes: 60 };
  assert.equal(allowed([], '2026-10-19T02:30:00Z', night), true); // 23:30 em Brasília
  assert.equal(allowed([], '2026-10-19T04:30:00Z', night), true); // 01:30
  assert.equal(allowed([], '2026-10-19T06:30:00Z', night), false); // 03:30
  const allDay = { start_minute: 0, end_minute: 0, interval_minutes: 60 };
  assert.equal(allowed([], '2026-10-19T06:30:00Z', allDay), true);
});

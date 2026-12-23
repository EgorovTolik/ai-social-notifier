// test/recipients-e2e.test.ts — task-27 daemon e2e (мок TG + мок VK + MCP-клиент):
// recipients[] fan-out (два VK-получателя → два msgId), to-фильтр, reply на любого получателя
// + mirror во все recipients чужих каналов, allowlist union-filter, captureIds → candidates
// в tg_status.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error — .mjs без типов
import { startMockBot } from './mock-bot-api.mjs';
import { MockVkApi } from './mock-vk-api.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startDaemon, type DaemonHandle } from '../src/daemon.js';

const TG_MAIN = -1001234567890;
const TG_SECOND = -100999;
const VK_GROUP = -12345;
const VK_OWNER = 60638058;
/** Peer из allowedIds (union-фильтр): НЕ в allowedPeerIds, но всё равно принимается. */
const VK_UNION_PEER = 700000001;
/** Peer вне allowlist'а → captureIds пишет кандидата. */
const VK_STRANGER = 999999;

let bot: { baseUrl: string; port: number; close: () => Promise<void> };
let vk: any;
let stateDir: string;
let configPath: string;
let daemon: DaemonHandle;
let client: Client;

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 8000, stepMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await cond()) return;
    if (Date.now() >= deadline) throw new Error('waitFor: таймаут');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

async function callTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await client.callTool({ name, arguments: args });
  const text = result?.content?.[0]?.text ?? '';
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { isError: result?.isError === true, content: text, parsed };
}

async function tgLog(): Promise<any[]> {
  return (await (await fetch(`${bot.baseUrl}/_log`)).json()) as any[];
}
async function vkLog(): Promise<any[]> {
  return (await (await fetch(`${vk.baseUrl}/_log`)).json()) as any[];
}

beforeAll(async () => {
  bot = await startMockBot();
  vk = new MockVkApi();
  await vk.start();
  stateDir = mkdtempSync(join(tmpdir(), 'recipients-e2e-state-'));
  configPath = join(stateDir, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      stateDir,
      channels: {
        telegram: {
          enabled: true,
          token: 'test-token',
          baseUrl: bot.baseUrl,
          recipients: [
            { id: TG_MAIN, label: 'main' },
            { id: TG_SECOND, label: 'second' },
          ],
        },
        vk: {
          enabled: true,
          groupId: 12345,
          token: 'vk-token',
          baseUrl: `${vk.baseUrl}/method/`,
          recipients: [
            { id: VK_GROUP, label: 'group' },
            { id: VK_OWNER, label: 'owner' },
          ],
          allowedPeerIds: [VK_OWNER],
          allowedIds: [VK_UNION_PEER],
          captureIds: true,
        },
      },
      defaultChannels: ['telegram', 'vk'],
      wake: { default: 'poll' },
    }),
  );
  daemon = await startDaemon({ configPath, port: 0, pollTimeoutSec: 0.2, pollIntervalMs: 50, log: () => {}, warn: () => {} });
  client = new Client({ name: 'recipients-e2e', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${daemon.port}/mcp`));
  await client.connect(transport);
}, 30000);

afterAll(async () => {
  await client.close().catch(() => {});
  await daemon.close().catch(() => {});
  await bot.close();
  await vk.close();
  rmSync(stateDir, { recursive: true, force: true });
});

describe('recipients e2e (daemon + мок TG/VK + MCP)', () => {
  it('tg_send → fan-out: два VK-получателя получают сообщения (два msgId), TG — оба recipients', async () => {
    const res = await callTool('tg_send', { text: 'отчёт v5', session_to: 'e2e-agent', task: 'e2e задача recipients' });
    expect(res.isError).toBe(false);
    const body = res.parsed;
    expect(Object.keys(body.messageIds).sort()).toEqual(['telegram', 'vk']);
    // deliveredTo: 2 tg + 2 vk = 4 публикации с маппингом на recipientId
    expect(body.deliveredTo).toHaveLength(4);
    const vkPubs = body.deliveredTo.filter((d: any) => d.channel === 'vk');
    expect(vkPubs.map((d: any) => String(d.recipient)).sort()).toEqual([String(VK_GROUP), String(VK_OWNER)]);
    expect(vkPubs[0].msgId).toBeTruthy();
    expect(vkPubs[1].msgId).toBeTruthy();
    expect(String(vkPubs[0].msgId)).not.toBe(String(vkPubs[1].msgId));

    // мок-логи: VK messages.send к обоим peer_id; TG sendMessage в оба chat_id
    const vl = (await vkLog()).filter((e) => e.type === 'message');
    const peers = [...new Set(vl.map((e) => String(e.peer_id)))].sort();
    expect(peers).toEqual([String(VK_GROUP), String(VK_OWNER)]);
    const tl = (await tgLog()).filter((e) => e.type === 'message');
    const chats = [...new Set(tl.map((e) => String(e.chat_id)))].sort();
    expect(chats).toEqual([String(TG_MAIN), String(TG_SECOND)]);
    // подпись [agent | task] — у каждой ветки получателя своя (первое сообщение цепочки)
    for (const m of vl) expect(m.text).toContain('[e2e-agent | e2e задача recipients]');
    for (const m of tl) expect(m.text).toContain('[e2e-agent | e2e задача recipients]');
  }, 20000);

  it('to-фильтр: to:["owner"] → доставка только VK-owner; неизвестный to → isError со списком', async () => {
    const before = (await vkLog()).filter((e) => e.type === 'message').length;
    const res = await callTool('tg_send', { text: 'только owner', session_to: 'e2e-to', task: 'e2e to-фильтр', to: ['owner'] });
    expect(res.isError).toBe(false);
    expect(res.parsed.deliveredTo).toHaveLength(1);
    expect(String(res.parsed.deliveredTo[0].recipient)).toBe(String(VK_OWNER));
    await waitFor(async () => (await vkLog()).filter((e) => e.type === 'message').length > before);
    const after = (await vkLog()).filter((e) => e.type === 'message').slice(before);
    expect(after.every((e) => String(e.peer_id) === String(VK_OWNER))).toBe(true);

    const bad = await callTool('tg_send', { text: 'хз-кому', session_to: 'e2e-to2', task: 'e2e to-фильтр 2', to: ['нет-такого'] });
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain('нет-такого');
    expect(bad.content).toContain('vk/owner=');
    expect(bad.content).toContain('telegram/main=');
  }, 20000);

  it('ask → reply от peer из allowedIds (union) на сообщение group-получателя → ask answered + mirror в оба TG recipients', async () => {
    const res = await callTool('tg_ask', {
      text: 'union-вопрос?',
      session_to: 'e2e-union',
      task: 'e2e union task',
      buttons: [{ label: 'Да', data: 'yes' }],
      timeout_s: 60,
    });
    expect(res.isError).toBe(false);
    const body = res.parsed;
    const vkPubs = body.deliveredTo.filter((d: any) => d.channel === 'vk');
    expect(vkPubs).toHaveLength(2);
    const groupPub = vkPubs.find((d: any) => String(d.recipient) === String(VK_GROUP));
    expect(groupPub).toBeTruthy();

    // ответ-replay от VK_UNION_PEER (в allowedPeerIds НЕ входит — проходит только через union с allowedIds)
    vk.injectUpdate({
      type: 'message_new',
      object: {
        message: {
          id: 880001,
          peer_id: VK_UNION_PEER,
          text: 'да, отправь',
          reply_id: groupPub.msgId,
        },
      },
    });

    // ask закрыт первым ответом в ЛЮБОМ получателе
    await waitFor(async () => {
      const status = await callTool('tg_status');
      return (status.parsed.asks.pending as any[]).every((a) => a.sessionTo !== 'e2e-union');
    }, 10000);

    // mirror «👤 user: …» — во ОБА recipients telegram-канала (vk — канал-источник, исключён)
    await waitFor(async () => {
      const log = await tgLog();
      const mirrors = log.filter((e) => e.type === 'message' && typeof e.text === 'string' && e.text.includes('да, отправь'));
      return new Set(mirrors.map((e) => String(e.chat_id))).size === 2;
    }, 10000);
    const mirrors = (await tgLog()).filter((e) => e.type === 'message' && typeof e.text === 'string' && e.text.includes('да, отправь'));
    expect(new Set(mirrors.map((e) => String(e.chat_id)))).toEqual(new Set([String(TG_MAIN), String(TG_SECOND)]));

    // история ask: agent + user записи
    const history = await callTool('tg_history', { ask_id: body.askId });
    const froms = history.parsed.entries.map((e: any) => e.from);
    expect(froms).toContain('agent');
    expect(froms).toContain('user');
  }, 30000);

  it('ask → клик VK-кнопки от owner-peer (троичные ключи цепочки) → ask answered', async () => {
    const res = await callTool('tg_ask', {
      text: 'кнопочный v5?',
      session_to: 'e2e-btn',
      task: 'e2e btn task',
      buttons: [{ label: '✅ Да', data: 'yes' }],
      timeout_s: 60,
    });
    expect(res.isError).toBe(false);
    vk.clickAsMessage({ label: '✅ Да', peerId: VK_OWNER, fromId: VK_OWNER });
    await waitFor(async () => {
      const status = await callTool('tg_status');
      return (status.parsed.asks.pending as any[]).every((a) => a.sessionTo !== 'e2e-btn');
    }, 10000);
  }, 30000);

  it('captureIds: чужой peer → кандидат в candidates.json + tg_status.candidates[]; union-peer не кандидат', async () => {
    // сообщение от stranger'а (вне allowlist) → capture вместо drop
    vk.injectUpdate({
      type: 'message_new',
      object: { message: { id: 880002, peer_id: VK_STRANGER, text: 'привет, кто это?' } },
    });
    await waitFor(() => {
      try {
        const raw = JSON.parse(readFileSync(join(stateDir, 'candidates.json'), 'utf8'));
        return Object.keys(raw).includes(`vk|${VK_STRANGER}`);
      } catch {
        return false;
      }
    }, 10000);
    const store = JSON.parse(readFileSync(join(stateDir, 'candidates.json'), 'utf8'));
    expect(store[`vk|${VK_STRANGER}`]).toMatchObject({ channel: 'vk', peerId: String(VK_STRANGER), firstText: 'привет, кто это?', count: 1 });
    // union-peer (allowedIds) — принимается, кандидатом НЕ становится
    expect(store[`vk|${VK_UNION_PEER}`]).toBeUndefined();

    // tg_status показывает кандидатов (captureIds включён на vk)
    const status = await callTool('tg_status');
    const cand = (status.parsed.candidates as any[]).find((c) => c.peerId === String(VK_STRANGER));
    expect(cand).toBeTruthy();
    expect(cand.count).toBe(1);
    // recipients по каналам видны в статусе
    expect(status.parsed.channels.telegram.recipients).toHaveLength(2);
    expect(status.parsed.channels.vk.recipients.map((r: any) => r.label)).toEqual(['group', 'owner']);
  }, 20000);
});